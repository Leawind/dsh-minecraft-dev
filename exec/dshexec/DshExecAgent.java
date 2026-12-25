package dshexec;

import java.lang.instrument.Instrumentation;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

/**
 * The agent the host loads into a running game JVM with the Attach API.
 *
 * The first load starts the control channel and writes its endpoint into the
 * agreed file; a later load only rotates the token, so attaching again never
 * leaves two listeners behind.
 */
public final class DshExecAgent {
  private static volatile Instrumentation instrumentation;
  private static volatile Channel channel;

  private DshExecAgent() {}

  public static void agentmain(String args, Instrumentation inst) throws Exception {
    instrumentation = inst;
    Map<String, String> options = Channel.options(args == null ? "" : args);
    Path dir = Channel.directory(options);
    String hash = options.getOrDefault("hash", "");
    Files.createDirectories(dir);
    start(dir, hash);
  }

  private static synchronized void start(Path dir, String hash) throws Exception {
    if (channel == null) channel = Channel.start(dir, hash, instrumentation);
    else channel.rotate(hash);
  }
}
