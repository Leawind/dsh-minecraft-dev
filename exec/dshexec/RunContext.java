package dshexec;

/**
 * What a snippet receives from the host.
 *
 * The snippet never needs a game class at compile time: the side and the game
 * instance come through this object, and the host decides which thread the
 * snippet runs on.
 */
public final class RunContext {
  private final String side;
  private final Object game;
  private final boolean onGameThread;
  private final ClassLoader gameClassLoader;

  RunContext(String side, Object game, boolean onGameThread, ClassLoader gameClassLoader) {
    this.side = side;
    this.game = game;
    this.onGameThread = onGameThread;
    this.gameClassLoader = gameClassLoader;
  }

  /** Which side the host asked for: "client" or "server". */
  public String side() {
    return side;
  }

  /**
   * The game instance of that side as an Object, or null when that side has not
   * loaded it or the agent could not reach it; a snippet can then look for it on
   * its own.
   */
  public Object game() {
    return game;
  }

  /** The exact class of the game instance, or null when no instance was reached. */
  public Class<?> gameClass() {
    return game == null ? null : game.getClass();
  }

  /**
   * The loader that defined the game instance, and the parent of the snippet's
   * own loader. Use it when loading another game class by name explicitly.
   */
  public ClassLoader gameClassLoader() {
    return gameClassLoader;
  }

  /** Whether this code runs on a game thread (false: it runs on the agent's request thread). */
  public boolean onGameThread() {
    return onGameThread;
  }

  /** The process id of the game JVM. */
  public long pid() {
    return ProcessHandle.current().pid();
  }

  /** Print one line to the game's stdout; the run log shows it with the [dsh-exec] prefix. */
  public void log(String message) {
    System.out.println("[dsh-exec] " + message);
    System.out.flush();
  }
}
