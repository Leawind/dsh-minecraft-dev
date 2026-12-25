package dshexec;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.lang.instrument.Instrumentation;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.TimeoutException;

/**
 * The control channel the host talks to: a loopback TCP socket, a token that only
 * the port file carries, and one request per connection.
 *
 * The request is one tab-separated line: protocol, token, side, timeout in
 * milliseconds, operation, thread, wait in milliseconds, and the payload as
 * base64. The operation is `run` (the payload is a snippet body) or `command` (the
 * payload is a server command, executed on the server thread of the target). The
 * answer is one JSON line, which says which step failed when one does.
 */
final class Channel {
  static final int PROTOCOL = 2;

  /** Protocol, token, side, timeout, operation, thread, wait, payload. */
  private static final int FIELDS = 8;
  private static final long MAX_AFTER_MS = 600_000L;

  private static final SecureRandom RANDOM = new SecureRandom();
  private final Path dir;
  private final Instrumentation instrumentation;
  private final ServerSocket server;
  private volatile String token = "";
  private volatile String hash = "";

  private Channel(Path dir, ServerSocket server, String hash, Instrumentation instrumentation) {
    this.dir = dir;
    this.server = server;
    this.hash = hash;
    this.instrumentation = instrumentation;
  }

  static Channel start(Path dir, String hash, Instrumentation instrumentation) throws IOException {
    ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
    Channel channel = new Channel(dir, server, hash, instrumentation);
    channel.rotate(hash);
    Thread thread = new Thread(channel::acceptLoop, "dsh-exec-channel");
    thread.setDaemon(true);
    thread.start();
    return channel;
  }

  /**
   * Publish the endpoint again with a fresh token.
   *
   * Attaching twice must not start a second listener, so a repeated agentmain only
   * comes here: the old token stops working and the file names the new one.
   */
  synchronized void rotate(String hash) throws IOException {
    this.hash = hash;
    this.token = newToken();
    long pid = ProcessHandle.current().pid();
    String text =
        "{\"pid\":"
            + pid
            + ",\"port\":"
            + server.getLocalPort()
            + ",\"token\":"
            + Json.quote(token)
            + ",\"protocol\":"
            + PROTOCOL
            + ",\"hash\":"
            + Json.quote(hash)
            + "}\n";
    Path file = dir.resolve(pid + ".port");
    Path temp = dir.resolve(pid + ".port.tmp");
    Files.writeString(temp, text, StandardCharsets.UTF_8);
    try {
      Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    } catch (IOException unsupported) {
      Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING);
    }
  }

  private void acceptLoop() {
    while (!server.isClosed()) {
      try {
        Socket socket = server.accept();
        Thread worker = new Thread(() -> handle(socket), "dsh-exec-request");
        worker.setDaemon(true);
        worker.start();
      } catch (IOException error) {
        if (server.isClosed()) return;
      }
    }
  }

  private void handle(Socket socket) {
    try (Socket open = socket) {
      open.setSoTimeout(30_000);
      BufferedReader reader =
          new BufferedReader(new InputStreamReader(open.getInputStream(), StandardCharsets.UTF_8));
      Writer writer = new OutputStreamWriter(open.getOutputStream(), StandardCharsets.UTF_8);
      String line = reader.readLine();
      if (line == null) return;
      String answer;
      try {
        answer = answer(line);
      } catch (Throwable error) {
        answer =
            response(
                false,
                "channel",
                "the agent failed before it could run the request: " + Snippet.trace(error),
                null,
                null,
                null);
      }
      writer.write(answer);
      writer.write('\n');
      writer.flush();
    } catch (Throwable ignored) {
      // A half-open connection is the host's timeout, not a state to keep.
    }
  }

  private String answer(String line) {
    String[] parts = line.split("\t", -1);
    if (parts.length != FIELDS || !String.valueOf(PROTOCOL).equals(parts[0])) {
      return response(
          false, "channel", "unreadable request: the host and this agent disagree on the protocol", null, null, null);
    }
    if (!parts[1].equals(token)) {
      return response(
          false,
          "channel",
          "the token does not match: the host attached again and read the new one; call exec again",
          null,
          null,
          null);
    }
    String side = parts[2];
    if (!side.equals("client") && !side.equals("server")) {
      return response(false, "channel", "side must be client or server", null, null, null);
    }
    long timeoutMs;
    try {
      timeoutMs = Math.min(Math.max(Long.parseLong(parts[3]), 1_000L), 600_000L);
    } catch (NumberFormatException error) {
      return response(false, "channel", "timeout is not a number", null, null, null);
    }
    String operation = parts[4];
    if (!operation.equals("run") && !operation.equals("command")) {
      return response(false, "channel", "operation must be run or command", null, null, null);
    }
    boolean background = parts[5].equals("background");
    long afterMs;
    try {
      afterMs = Math.min(Math.max(Long.parseLong(parts[6]), 0L), MAX_AFTER_MS);
    } catch (NumberFormatException error) {
      return response(false, "channel", "the wait is not a number", null, null, null);
    }
    String payload;
    try {
      payload = new String(Base64.getDecoder().decode(parts[7]), StandardCharsets.UTF_8);
    } catch (IllegalArgumentException error) {
      return response(false, "channel", "the payload is not valid base64", null, null, null);
    }
    return operation.equals("command")
        ? command(payload, timeoutMs)
        : execute(payload, side, timeoutMs, background, afterMs);
  }

  private String execute(String code, String side, long timeoutMs, boolean background, long afterMs) {
    long waited = waitBefore(afterMs);
    Long waitedMs = afterMs > 0 ? Long.valueOf(waited) : null;
    Object game = Game.instanceFor(side, instrumentation);
    ClassLoader gameLoader = game == null || game.getClass().getClassLoader() == null
        ? Game.loader(instrumentation)
        : game.getClass().getClassLoader();
    try {
      Class<?> snippet = Snippet.compile(code, gameLoader, agentJar());
      boolean onGameThread = !background && Game.canDispatch(game);
      RunContext context = new RunContext(side, game, onGameThread, gameLoader);
      Callable<Object> task = () -> Snippet.invoke(snippet, context);
      Object value = onGameThread ? Game.onGameThread(game, task, timeoutMs) : Game.onRequestThread(task, timeoutMs);
      return response(true, "done", Snippet.describe(value), onGameThread ? "game" : "background", game != null, waitedMs);
    } catch (Snippet.CompileFailure failure) {
      return response(false, "compile", failure.getMessage(), null, null, waitedMs);
    } catch (TimeoutException timeout) {
      return response(
          false,
          "timeout",
          "no result in " + (timeoutMs / 1000) + "s: the snippet may still be running",
          null,
          game != null,
          waitedMs);
    } catch (Throwable error) {
      return response(false, "exec", Snippet.trace(error), null, game != null, waitedMs);
    }
  }

  /**
   * Run one command on the target's server thread.
   *
   * The command source is the server's own: on a client that means its integrated
   * server, so no RCON endpoint is involved. The command's feedback goes where
   * that source sends it, which is the game log.
   */
  private String command(String text, long timeoutMs) {
    Object server;
    try {
      server = Game.instanceFor("server", instrumentation);
    } catch (Throwable error) {
      return response(false, "server", "cannot reach a server instance: " + error, null, null, null);
    }
    if (server == null) {
      return response(
          false,
          "server",
          "this JVM has no reachable server instance: a client has one once it is in a world, and a server once it has started",
          null,
          Boolean.FALSE,
          null);
    }
    try {
      Callable<Object> task = () -> Commands.perform(server, text);
      Object value = Game.onGameThread(server, task, timeoutMs);
      return response(true, "done", String.valueOf(value), "game", Boolean.TRUE, null);
    } catch (TimeoutException timeout) {
      return response(
          false,
          "timeout",
          "no result in " + (timeoutMs / 1000) + "s: the command may still be running",
          "game",
          Boolean.TRUE,
          null);
    } catch (Commands.Rejected rejected) {
      return response(false, "command", rejected.getMessage(), "game", Boolean.TRUE, null);
    } catch (Throwable error) {
      return response(false, "exec", Snippet.trace(error), "game", Boolean.TRUE, null);
    }
  }

  /** The wait the host asked for, done on this request's own thread before anything is submitted. */
  private static long waitBefore(long afterMs) {
    if (afterMs <= 0) return 0;
    long started = System.nanoTime();
    try {
      Thread.sleep(afterMs);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
    return (System.nanoTime() - started) / 1_000_000L;
  }

  private static String response(boolean ok, String stage, String result, String thread, Boolean game, Long waited) {
    StringBuilder line = new StringBuilder("{\"ok\":");
    line.append(ok);
    line.append(",\"stage\":").append(Json.quote(stage));
    line.append(",\"result\":").append(Json.quote(result));
    if (thread != null) line.append(",\"thread\":").append(Json.quote(thread));
    if (game != null) line.append(",\"game\":").append(game.booleanValue());
    if (waited != null) line.append(",\"waited\":").append(waited.longValue());
    return line.append('}').toString();
  }

  private static Path agentJar() {
    try {
      return Path.of(DshExecAgent.class.getProtectionDomain().getCodeSource().getLocation().toURI());
    } catch (Throwable error) {
      return null;
    }
  }

  private static String newToken() {
    byte[] bytes = new byte[32];
    RANDOM.nextBytes(bytes);
    StringBuilder text = new StringBuilder(bytes.length * 2);
    for (byte value : bytes) text.append(String.format("%02x", value));
    return text.toString();
  }

  /** Agent options, shared with the host: `v=<protocol>&hash=<hex>&dir=<base64url utf-8>`. */
  static Map<String, String> options(String args) {
    Map<String, String> options = new java.util.HashMap<>();
    for (String pair : args.split("&")) {
      int equals = pair.indexOf('=');
      if (equals <= 0) continue;
      options.put(pair.substring(0, equals), pair.substring(equals + 1));
    }
    return options;
  }

  static Path directory(Map<String, String> options) throws IOException {
    String encoded = options.get("dir");
    if (encoded == null || encoded.isEmpty()) throw new IOException("agent option dir is missing");
    return Path.of(new String(Base64.getUrlDecoder().decode(encoded), StandardCharsets.UTF_8));
  }
}
