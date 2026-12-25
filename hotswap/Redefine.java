import com.sun.jdi.Bootstrap;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Redefines classes in a running JVM over JDWP, from the JDK's own JDI.
 *
 * Usage: java --add-modules jdk.jdi Redefine.java <port> <retry|once> <fqcn> <classfile> [...]
 *
 * Every class prints one JSON line on stdout:
 *   {"class":"a.b.C","ok":true}
 *   {"class":"a.b.C","ok":false,"kind":"structural","error":"UnsupportedOperationException: schema change not implemented"}
 *   {"class":"a.b.C","ok":false,"kind":"not-loaded","error":"class not loaded"}
 *
 * A failed batch is retried class by class only in "retry" mode. In "once"
 * mode it prints one batch line instead; the caller is a target where a second
 * redefine can hang or crash the JVM.
 */
public final class Redefine {
  private Redefine() {}

  public static void main(String[] args) throws Exception {
    if (args.length < 3 || (args.length - 2) % 2 != 0 || !(args[1].equals("retry") || args[1].equals("once"))) {
      System.out.println("{\"error\":\"usage: <port> <retry|once> <fqcn> <classfile> [...]\"}");
      System.exit(2);
    }

    int port = Integer.parseInt(args[0]);
    boolean retry = args[1].equals("retry");
    VirtualMachine vm = attach(port);
    boolean failed = false;
    try {
      List<Map.Entry<ReferenceType, byte[]>> batch = new ArrayList<>();
      Set<String> names = new HashSet<>();
      for (int i = 2; i + 1 < args.length; i += 2) {
        String name = args[i];
        byte[] bytes = Files.readAllBytes(Path.of(args[i + 1]));
        if (!names.add(name)) {
          report(name, false, "ambiguous", "duplicate entry for the same class");
          failed = true;
          continue;
        }
        List<ReferenceType> found = vm.classesByName(name);
        if (found.isEmpty()) {
          report(name, false, "not-loaded", "class not loaded");
          continue;
        }
        if (found.size() > 1) {
          report(name, false, "ambiguous", "loaded by " + found.size() + " class loaders");
          failed = true;
          continue;
        }
        batch.add(Map.entry(found.get(0), bytes));
      }

      if (!batch.isEmpty()) {
        Map<ReferenceType, byte[]> all = new LinkedHashMap<>();
        for (Map.Entry<ReferenceType, byte[]> entry : batch) all.put(entry.getKey(), entry.getValue());
        try {
          vm.redefineClasses(all);
          for (ReferenceType type : all.keySet()) report(type.name(), true, null, null);
        } catch (Throwable error) {
          if (retry) {
            // One incompatible class fails the batch, so retry one by one: the
            // result then says which classes took effect and which need a restart.
            for (Map.Entry<ReferenceType, byte[]> entry : batch) {
              try {
                vm.redefineClasses(Map.of(entry.getKey(), entry.getValue()));
                report(entry.getKey().name(), true, null, null);
              } catch (Throwable perClass) {
                report(entry.getKey().name(), false, kindOf(perClass), message(perClass));
                failed = true;
              }
            }
          } else {
            batchFailure(error);
            failed = true;
          }
        }
      }
    } finally {
      vm.dispose();
    }
    System.exit(failed ? 1 : 0);
  }

  private static VirtualMachine attach(int port) throws Exception {
    for (AttachingConnector candidate : Bootstrap.virtualMachineManager().attachingConnectors()) {
      if (!candidate.name().equals("com.sun.jdi.SocketAttach")) continue;
      Map<String, Connector.Argument> options = candidate.defaultArguments();
      options.get("hostname").setValue("localhost");
      options.get("port").setValue(String.valueOf(port));
      return candidate.attach(options);
    }
    throw new IllegalStateException("the JDK provides no SocketAttach connector");
  }

  /** Classify by the JDI/JVM failure itself, not by wording that can change between JDKs. */
  private static String kindOf(Throwable error) {
    if (error instanceof UnsupportedOperationException) return "structural";
    if (error instanceof LinkageError) return "invalid-class";
    return "failed";
  }

  private static String message(Throwable error) {
    String text = error.getMessage();
    if (text == null || text.isBlank()) text = error.getClass().getSimpleName();
    else text = error.getClass().getSimpleName() + ": " + text;
    return text.replace("\\", "/").replace("\"", "'").replaceAll("\\s+", " ").trim();
  }

  private static void report(String name, boolean ok, String kind, String error) {
    StringBuilder line = new StringBuilder("{\"class\":\"").append(name).append("\",\"ok\":").append(ok);
    if (kind != null) line.append(",\"kind\":\"").append(kind).append('"');
    if (error != null) line.append(",\"error\":\"").append(error).append('"');
    line.append('}');
    System.out.println(line);
  }

  /** A failed batch when per-class retry is deliberately disabled. */
  private static void batchFailure(Throwable error) {
    System.out.println(
      "{\"batch\":true,\"ok\":false,\"kind\":\"" + kindOf(error) + "\",\"error\":\"" + message(error) + "\"}"
    );
  }
}
