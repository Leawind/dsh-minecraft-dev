package dshexec;

import java.lang.instrument.Instrumentation;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

/**
 * The game process: which class represents its side, the instance of that class,
 * and the event loop that runs code on the game's own thread.
 *
 * The two class names below are the ordered entry points this lookup tries, not a
 * table of versions: the requested side's own class first, then the client's
 * class when the side is a server (whose instance belongs to the client). They
 * are the only game names in the agent; no version or loader name is consulted.
 * Finding the class through the instrumentation means the loader that actually
 * loaded it is used, which matters for a mod loader that does not put the game
 * on the system class path.
 *
 * A version exposes its instance differently: a static accessor, a static field,
 * a getter on the client, or — when the dedicated server keeps it only in a
 * running thread — the thread's captured runnable. Each strategy is tried
 * generically, and the answer is null when none of them holds.
 */
final class Game {
  private static final String CLIENT = "net.minecraft.client.Minecraft";
  private static final String SERVER = "net.minecraft.server.MinecraftServer";
  private static final String GAME_PACKAGE = "net.minecraft.";

  private Game() {}

  /** The class of the requested side, or null when that side has nothing loaded. */
  static Class<?> type(String side, Instrumentation instrumentation) {
    String wanted = "server".equals(side) ? SERVER : CLIENT;
    Class<?> found = loaded(wanted, instrumentation);
    if (found != null) return found;

    // The game loader is not the system loader: ask the side that is already
    // loaded, then the system loader, whether it can name the other one.
    Class<?> client = loaded(CLIENT, instrumentation);
    ClassLoader[] loaders = {
      client == null ? null : client.getClassLoader(),
      ClassLoader.getSystemClassLoader()
    };
    for (ClassLoader loader : loaders) {
      if (loader == null) continue;
      try {
        return Class.forName(wanted, false, loader);
      } catch (Throwable ignored) {
        // Keep looking.
      }
    }
    return null;
  }

  /** The loader the game classes live in, which a snippet's loader must use as its parent. */
  static ClassLoader loader(Instrumentation instrumentation) {
    for (String name : new String[] {CLIENT, SERVER}) {
      Class<?> found = loaded(name, instrumentation);
      if (found != null && found.getClassLoader() != null) return found.getClassLoader();
    }
    return ClassLoader.getSystemClassLoader();
  }

  /**
   * The instance of that side: the static accessors and fields of the class, a
   * static field anywhere in the game's own packages, or the integrated server
   * reachable from the client's instance. Null when none of them has it.
   */
  static Object instanceFor(String side, Instrumentation instrumentation) {
    Class<?> type = type(side, instrumentation);
    Object value = type == null ? null : instance(type, instrumentation);
    if (value != null || "client".equals(side)) return value;
    // An integrated server has no singleton of its own: the client owns it.
    Class<?> clientType = type(CLIENT.equals(side) ? side : "client", instrumentation);
    Object client = clientType == null ? null : instance(clientType, instrumentation);
    return client == null ? null : related(client, type);
  }

  /** The instance a class itself points at: a static accessor, then a static field. */
  static Object instance(Class<?> type, Instrumentation instrumentation) {
    Object value = statics(type);
    if (value != null) return value;
    if (instrumentation == null) return null;

    // A dedicated server may keep its singleton in a private static field of
    // another game class. The scan stays inside the game's own packages.
    for (Class<?> loaded : instrumentation.getAllLoadedClasses()) {
      if (!loaded.getName().startsWith(GAME_PACKAGE)) continue;
      value = staticField(loaded, type);
      if (value != null) return value;
    }

    // A dedicated server that has no singleton at all keeps the server in the
    // runnable of its server thread (the thread target lambda captures the
    // `AtomicReference` used by MinecraftServer.spin in 26.4).
    return fromThreads(type, instrumentation);
  }

  /** Look through running threads for one whose target reaches the game instance. */
  private static Object fromThreads(Class<?> type, Instrumentation instrumentation) {
    openThreadTarget(instrumentation);
    for (Thread thread : Thread.getAllStackTraces().keySet()) {
      Object found = fromFields(threadTask(thread), type, 2, Collections.newSetFromMap(new IdentityHashMap<>()));
      if (found != null) return found;
    }
    return null;
  }

  /**
   * Open `java.lang` to this agent so Thread's private task field is readable.
   * The module is opened once per target JVM; a failure leaves the normal lookup
   * intact and simply skips the thread strategy.
   */
  private static void openThreadTarget(Instrumentation instrumentation) {
    if (instrumentation == null) return;
    try {
      Map<String, Set<Module>> opens = Map.of("java.lang", Set.of(Game.class.getModule()));
      instrumentation.redefineModule(
          Thread.class.getModule(), Set.of(), Map.of(), opens, Set.of(), Map.of());
    } catch (Throwable ignored) {
      // The reflective access below reports whether the package is open.
    }
  }

  /** The Runnable a Thread was constructed with, across JDK Thread layouts. */
  private static Object threadTask(Thread thread) {
    Object holder = readField(thread, "holder");
    if (holder != null) {
      Object task = readField(holder, "task");
      if (task != null) return task;
    }
    return readField(thread, "target");
  }

  private static Object readField(Object owner, String name) {
    if (owner == null) return null;
    for (Class<?> current = owner.getClass(); current != null && current != Object.class; current = current.getSuperclass()) {
      try {
        Field field = current.getDeclaredField(name);
        field.setAccessible(true);
        return field.get(owner);
      } catch (NoSuchFieldException ignored) {
        // Try the superclass or the other Thread layout.
      } catch (Throwable ignored) {
        return null;
      }
    }
    return null;
  }

  /** Find a value of the game type in the runnable's captured fields. */
  private static Object fromFields(Object owner, Class<?> type, int depth, Set<Object> seen) {
    if (owner == null || depth < 0 || !seen.add(owner)) return null;
    if (type.isInstance(owner)) return owner;
    if (owner instanceof AtomicReference<?> reference) {
      Object value = reference.get();
      if (value != null && type.isInstance(value)) return value;
    }
    String name = owner.getClass().getName();
    if (name.startsWith("java.") || name.startsWith("javax.") || name.startsWith("jdk.")) return null;
    for (Class<?> current = owner.getClass(); current != null && current != Object.class; current = current.getSuperclass()) {
      for (Field field : current.getDeclaredFields()) {
        if (Modifier.isStatic(field.getModifiers()) || field.getType().isPrimitive()) continue;
        try {
          field.setAccessible(true);
          Object value = field.get(owner);
          Object found = fromFields(value, type, depth - 1, seen);
          if (found != null) return found;
        } catch (Throwable ignored) {
          // Try another captured field.
        }
      }
    }
    return null;
  }

  /** A value of `type` reachable from another game instance, such as the client's server. */
  static Object related(Object owner, Class<?> type) {
    if (owner == null) return null;
    for (Method method : owner.getClass().getMethods()) {
      if (method.getParameterCount() != 0) continue;
      Class<?> returns = method.getReturnType();
      boolean matches = type == null ? SERVER.equals(returns.getName()) : type.isAssignableFrom(returns);
      if (!matches) continue;
      try {
        Object value = method.invoke(owner);
        if (value != null) return value;
      } catch (Throwable ignored) {
        // A getter that cannot run is not the instance.
      }
    }
    return null;
  }

  /** Whether this game instance can be handed work for its own thread. */
  static boolean canDispatch(Object game) {
    return submitMethod(game) != null || executeMethod(game) != null;
  }

  /**
   * Run the task on the game's own thread and wait for it.
   *
   * A timeout cancels what it can; code that ignores the cancellation keeps
   * running, which is why the caller reports the timeout rather than claiming the
   * work stopped.
   */
  static Object onGameThread(Object game, Callable<Object> task, long timeoutMs) throws Exception {
    Method submit = submitMethod(game);
    if (submit != null) {
      try {
        Object scheduled = submit.invoke(game, task);
        if (scheduled instanceof Future) return await((Future<?>) scheduled, timeoutMs);
      } catch (Throwable error) {
        throw asException(unwrap(error));
      }
    }

    Method execute = executeMethod(game);
    if (execute == null) throw new IllegalStateException("cannot find a way to schedule work on the game thread");

    Object[] value = new Object[1];
    Throwable[] thrown = new Throwable[1];
    CountDownLatch done = new CountDownLatch(1);
    Runnable wrapped =
        () -> {
          try {
            value[0] = task.call();
          } catch (Throwable error) {
            thrown[0] = error;
          } finally {
            done.countDown();
          }
        };
    try {
      execute.invoke(game, wrapped);
    } catch (Throwable error) {
      throw asException(unwrap(error));
    }
    if (!done.await(timeoutMs, TimeUnit.MILLISECONDS)) throw new TimeoutException();
    if (thrown[0] != null) throw asException(thrown[0]);
    return value[0];
  }

  /** Run the task on a thread of its own and wait for it and for the timeout. */
  static Object onRequestThread(Callable<Object> task, long timeoutMs) throws Exception {
    Object[] value = new Object[1];
    Throwable[] thrown = new Throwable[1];
    Thread thread =
        new Thread(
            () -> {
              try {
                value[0] = task.call();
              } catch (Throwable error) {
                thrown[0] = error;
              }
            },
            "dsh-exec-snippet");
    thread.setDaemon(true);
    thread.start();
    thread.join(timeoutMs);
    if (thread.isAlive()) throw new TimeoutException();
    if (thrown[0] != null) throw asException(thrown[0]);
    return value[0];
  }

  /** The exception form of anything thrown, so a caller may declare `throws Exception`. */
  static Exception asException(Throwable error) {
    if (error instanceof Exception) return (Exception) error;
    if (error instanceof Error) throw (Error) error;
    return new IllegalStateException(error);
  }

  static Throwable unwrap(Throwable error) {
    Throwable current = error;
    while (true) {
      if (current instanceof InvocationTargetException && current.getCause() != null) current = current.getCause();
      else if (current instanceof ExecutionException && current.getCause() != null) current = current.getCause();
      else return current;
    }
  }

  private static Object await(Future<?> future, long timeoutMs) throws Exception {
    try {
      return future.get(timeoutMs, TimeUnit.MILLISECONDS);
    } catch (TimeoutException timeout) {
      future.cancel(true);
      throw timeout;
    } catch (ExecutionException failure) {
      throw asException(unwrap(failure));
    }
  }

  private static Class<?> loaded(String name, Instrumentation instrumentation) {
    if (instrumentation != null) {
      for (Class<?> loaded : instrumentation.getAllLoadedClasses()) {
        if (loaded.getName().equals(name)) return loaded;
      }
    }
    try {
      return Class.forName(name, false, ClassLoader.getSystemClassLoader());
    } catch (Throwable ignored) {
      return null;
    }
  }

  /** A static no-arg accessor, then a static field, of the class itself. */
  private static Object statics(Class<?> type) {
    for (Method method : type.getDeclaredMethods()) {
      if (!Modifier.isStatic(method.getModifiers()) || method.getParameterCount() != 0) continue;
      if (!type.isAssignableFrom(method.getReturnType())) continue;
      try {
        method.setAccessible(true);
        Object value = method.invoke(null);
        if (value != null) return value;
      } catch (Throwable ignored) {
        // Another accessor may still work.
      }
    }
    for (Field field : type.getDeclaredFields()) {
      if (!Modifier.isStatic(field.getModifiers()) || !type.isAssignableFrom(field.getType())) continue;
      try {
        field.setAccessible(true);
        Object value = field.get(null);
        if (value != null) return value;
      } catch (Throwable ignored) {
        // Not readable; keep looking.
      }
    }
    return null;
  }

  private static Object staticField(Class<?> holder, Class<?> type) {
    try {
      for (Field field : holder.getDeclaredFields()) {
        if (!Modifier.isStatic(field.getModifiers()) || !type.isAssignableFrom(field.getType())) continue;
        try {
          field.setAccessible(true);
          Object value = field.get(null);
          if (value != null) return value;
        } catch (Throwable ignored) {
          // Not readable; keep looking.
        }
      }
    } catch (Throwable ignored) {
      // A class whose fields cannot be listed contributes nothing.
    }
    return null;
  }

  private static Method submitMethod(Object game) {
    if (game == null) return null;
    for (Method method : game.getClass().getMethods()) {
      if (!method.getName().equals("submit") || method.getParameterCount() != 1) continue;
      if (method.getParameterTypes()[0].isAssignableFrom(Callable.class)) return method;
    }
    return null;
  }

  private static Method executeMethod(Object game) {
    if (game == null) return null;
    for (Method method : game.getClass().getMethods()) {
      if (!method.getName().equals("execute") || method.getParameterCount() != 1) continue;
      if (method.getParameterTypes()[0].isAssignableFrom(Runnable.class)) return method;
    }
    return null;
  }
}
