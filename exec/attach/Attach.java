import java.util.Objects;

import com.sun.tools.attach.VirtualMachine;

/**
 * Loads the exec agent into a running JVM with the JDK's own Attach API.
 *
 * Usage: java -cp <agent.jar> Attach <pid> <agent.jar> <agent options>
 *
 * The JVM must allow attaching: the same user, not started with
 * -XX:+DisableAttachMechanism, and not somewhere the attach mechanism cannot
 * reach. A failure prints why on stderr and exits 1.
 */
public final class Attach {
  private Attach() {}

  public static void main(String[] args) {
    if (args.length < 3) {
      System.err.println("usage: Attach <pid> <agent jar> <agent options>");
      System.exit(2);
    }
    VirtualMachine vm = null;
    try {
      vm = VirtualMachine.attach(Objects.requireNonNull(args[0], "pid"));
      vm.loadAgent(args[1], args[2]);
    } catch (Throwable error) {
      error.printStackTrace();
      System.exit(1);
    } finally {
      if (vm != null) {
        try {
          vm.detach();
        } catch (Throwable ignored) {
          // Detaching a dead VM is not a failure of the load.
        }
      }
    }
  }
}
