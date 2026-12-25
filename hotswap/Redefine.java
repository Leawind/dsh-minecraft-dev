import com.sun.jdi.Bootstrap;
import com.sun.jdi.ReferenceType;
import com.sun.jdi.VirtualMachine;
import com.sun.jdi.connect.AttachingConnector;
import com.sun.jdi.connect.Connector;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Redefines classes in a running JVM over JDWP, from the JDK's own JDI.
 *
 * Usage: java --add-modules jdk.jdi Redefine.java <port> <fqcn> <classfile> [...]
 *
 * Every attempted class prints one JSON line on stdout:
 *   {"class":"a.b.C","ok":true}
 *   {"class":"a.b.C","ok":false,"error":"schema change not implemented"}
 * Exit code 0 when every class was redefined, 1 when any failed.
 */
public final class Redefine {
  private Redefine() {}

  public static void main(String[] args) throws Exception {
    if (args.length < 3 || (args.length - 1) % 2 != 0) {
      System.out.println("{\"error\":\"usage: <port> <fqcn> <classfile> [...]\"}");
      System.exit(2);
    }

    int port = Integer.parseInt(args[0]);
    VirtualMachine vm = attach(port);
    boolean failed = false;
    try {
      List<Map.Entry<ReferenceType, byte[]>> batch = new ArrayList<>();
      for (int i = 1; i + 1 < args.length; i += 2) {
        String name = args[i];
        byte[] bytes = Files.readAllBytes(Path.of(args[i + 1]));
        List<ReferenceType> found = vm.classesByName(name);
        if (found.isEmpty()) {
          report(name, false, "class not loaded");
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
          for (ReferenceType type : all.keySet()) report(type.name(), true, null);
        } catch (Throwable error) {
          // One incompatible class fails the batch, so retry one by one: the
          // result then says which classes took effect and which need a restart.
          for (Map.Entry<ReferenceType, byte[]> entry : batch) {
            try {
              vm.redefineClasses(Map.of(entry.getKey(), entry.getValue()));
              report(entry.getKey().name(), true, null);
            } catch (Throwable perClass) {
              report(entry.getKey().name(), false, message(perClass));
              failed = true;
            }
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

  private static String message(Throwable error) {
    String text = error.getMessage();
    if (text == null || text.isBlank()) text = error.getClass().getSimpleName();
    return text.replace("\\", "/").replace("\"", "'").replaceAll("\\s+", " ").trim();
  }

  private static void report(String name, boolean ok, String error) {
    StringBuilder line = new StringBuilder("{\"class\":\"").append(name).append("\",\"ok\":").append(ok);
    if (error != null) line.append(",\"error\":\"").append(error).append('"');
    line.append('}');
    System.out.println(line);
  }
}
