package dshexec;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Runs one server command through the server's own command source.
 *
 * Only three entry-point method names are named here — the server's command source
 * factory, its command manager, and the prefixed-command entry point — and every
 * argument is handled as an Object whose type is taken from the value itself. No
 * class of the game or of its command library appears in this file, so no version
 * is pinned and no second copy of a library can disagree with the game about a
 * type.
 *
 * A rejected command is not this class's business: the game reports it through the
 * command source, and an exception the command throws comes back with its cause
 * text. This class only fails when the server's method shapes do not match.
 */
final class Commands {
  private Commands() {}

  /** A command that could not be run: the entry points are missing, or the command threw. */
  static final class Rejected extends Exception {
    Rejected(String message) {
      super(message);
    }
  }

  /**
   * Run `text` on the given server and answer what the command returned.
   *
   * @param server the server instance, whatever class it is
   * @param text the command, with or without a leading slash
   * @return the command's own result count
   */
  static Object perform(Object server, String text) throws Rejected {
    Object source = entry(server, "createCommandSourceStack");
    Object commands = entry(server, "getCommands");
    Class<?> sourceType = source.getClass();
    Method method = find(commands.getClass(), "performPrefixedCommand", sourceType, String.class);
    if (method == null) {
      throw new Rejected(
          "no performPrefixedCommand("
              + sourceType.getName()
              + ", String) on "
              + commands.getClass().getName()
              + "; its methods: "
              + names(commands.getClass()));
    }
    String command = text.startsWith("/") ? text.substring(1) : text;
    try {
      return method.invoke(commands, source, command);
    } catch (InvocationTargetException error) {
      throw new Rejected(messageOf(error.getCause() == null ? error : error.getCause()));
    } catch (Throwable error) {
      throw new Rejected(messageOf(error));
    }
  }

  /** A no-argument accessor of the server, by name. */
  private static Object entry(Object server, String name) throws Rejected {
    Method method = find(server.getClass(), name);
    if (method == null) {
      throw new Rejected(
          "no " + name + "() on " + server.getClass().getName() + "; its methods: " + names(server.getClass()));
    }
    try {
      Object value = method.invoke(server);
      if (value == null) throw new Rejected(name + "() returned null");
      return value;
    } catch (InvocationTargetException error) {
      throw new Rejected(messageOf(error.getCause() == null ? error : error.getCause()));
    } catch (Throwable error) {
      throw new Rejected(messageOf(error));
    }
  }

  /** A public method whose parameters accept these runtime types, exact match first. */
  private static Method find(Class<?> type, String name, Class<?>... parameters) {
    try {
      return type.getMethod(name, parameters);
    } catch (NoSuchMethodException missing) {
      // A subclass of the declared parameter still fits it.
      for (Method method : type.getMethods()) {
        if (!method.getName().equals(name) || method.getParameterCount() != parameters.length) continue;
        boolean fits = true;
        for (int index = 0; index < parameters.length; index++) {
          if (!method.getParameterTypes()[index].isAssignableFrom(parameters[index])) {
            fits = false;
            break;
          }
        }
        if (fits) return method;
      }
      return null;
    }
  }

  /** The names this type offers, for a failure message a caller can act on. */
  private static String names(Class<?> type) {
    StringBuilder text = new StringBuilder();
    int shown = 0;
    for (Method method : type.getMethods()) {
      if (method.getDeclaringClass() == Object.class) continue;
      if (shown == 24) {
        text.append("…");
        break;
      }
      if (shown > 0) text.append(", ");
      text.append(method.getName());
      shown++;
    }
    return text.toString();
  }

  private static String messageOf(Throwable error) {
    String message = error.getMessage();
    return message == null || message.isEmpty() ? error.getClass().getName() : message;
  }
}
