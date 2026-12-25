package dshexec;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.FileObject;
import javax.tools.ForwardingJavaFileManager;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * Compiles one snippet in memory and runs it.
 *
 * The snippet is a method body: its leading imports are lifted above the class
 * the host generates, the rest becomes the body of
 *
 * <pre>public static Object run(RunContext ctx) throws Exception</pre>
 *
 * The compiler in the game JVM is the host's own, so the snippet compiles against
 * exactly the classes the game runs.
 */
final class Snippet {
  private static final String CLASS_NAME = "DshSnippet";
  private static final String MISSING_RETURN = "compiler.err.missing.ret.stmt";

  private Snippet() {}

  /** What compilation produced, or why it stopped. */
  static final class CompileFailure extends Exception {
    CompileFailure(String diagnostics) {
      super(diagnostics);
    }
  }

  static Class<?> compile(String code, ClassLoader parent, Path agentJar) throws CompileFailure {
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) {
      throw new CompileFailure(
          "this JVM has no java.compiler module (a JRE or a runtime image without jdk.compiler): a snippet cannot be compiled here");
    }
    Attempt attempt = compileOnce(compiler, code, false, parent, agentJar);
    // A body written without a return is the common first attempt: add one and
    // compile again rather than making the caller write a dead `return null`.
    if (attempt.classes == null && attempt.missingReturn) {
      attempt = compileOnce(compiler, code, true, parent, agentJar);
    }
    if (attempt.classes == null) throw new CompileFailure(attempt.diagnostics);
    return load(attempt.classes, parent);
  }

  static Object invoke(Class<?> snippet, RunContext context) throws Exception {
    Method run = snippet.getMethod("run", RunContext.class);
    try {
      return run.invoke(null, context);
    } catch (InvocationTargetException error) {
      Throwable cause = error.getCause() == null ? error : error.getCause();
      if (cause instanceof Exception) throw (Exception) cause;
      if (cause instanceof Error) throw (Error) cause;
      throw error;
    }
  }

  /** One successful value as the host reports it: the class, then its own text. */
  static String describe(Object value) {
    if (value == null) return "null";
    String text;
    try {
      text = String.valueOf(value);
    } catch (Throwable error) {
      text = "<toString() threw " + error + ">";
    }
    return value.getClass().getName() + ": " + text;
  }

  /** A complete stack trace, which is what an exception is worth to the caller. */
  static String trace(Throwable error) {
    StringWriter text = new StringWriter();
    error.printStackTrace(new PrintWriter(text));
    return text.toString();
  }

  /** Prefix the snippet's imports to the generated class and wrap the body. */
  static String wrap(String code, boolean returnNull) {
    List<String> imports = new ArrayList<>();
    StringBuilder body = new StringBuilder();
    boolean head = true;
    for (String line : code.split("\r?\n", -1)) {
      String trimmed = line.trim();
      if (head) {
        if (trimmed.isEmpty()) continue;
        if (trimmed.startsWith("import ") && trimmed.endsWith(";")) {
          imports.add(trimmed);
          continue;
        }
        head = false;
      }
      body.append(line).append('\n');
    }

    StringBuilder source = new StringBuilder("import dshexec.RunContext;\n");
    for (String line : imports) source.append(line).append('\n');
    source.append("\npublic final class ").append(CLASS_NAME).append(" {\n");
    source.append("  public static Object run(RunContext ctx) throws Exception {\n");
    source.append(body);
    if (returnNull) source.append("    return null;\n");
    source.append("  }\n}\n");
    return source.toString();
  }

  private static Attempt compileOnce(
      JavaCompiler compiler, String code, boolean returnNull, ClassLoader parent, Path agentJar) {
    String source = wrap(code, returnNull);
    DiagnosticCollector<JavaFileObject> collector = new DiagnosticCollector<>();
    StandardJavaFileManager standard =
        compiler.getStandardFileManager(collector, Locale.ROOT, StandardCharsets.UTF_8);
    MemoryFileManager files = new MemoryFileManager(standard);
    boolean success;
    try {
      List<String> options = new ArrayList<>();
      options.add("-classpath");
      options.add(classpath(parent, agentJar));
      options.add("-proc:none");
      options.add("-nowarn");
      JavaCompiler.CompilationTask task =
          compiler.getTask(null, files, collector, options, null, List.of(new Source(CLASS_NAME + ".java", source)));
      success = Boolean.TRUE.equals(task.call());
    } catch (Throwable error) {
      return new Attempt(null, "the snippet compiler failed: " + error, false);
    } finally {
      try {
        files.close();
      } catch (Exception ignored) {
        // The manager is memory-only; losing it changes nothing.
      }
    }

    String diagnostics = diagnostics(collector.getDiagnostics());
    boolean missingReturn =
        collector.getDiagnostics().stream().anyMatch((diagnostic) -> MISSING_RETURN.equals(diagnostic.getCode()));
    if (!success) {
      return new Attempt(
          null, diagnostics.isEmpty() ? "compilation failed without a diagnostic" : diagnostics, missingReturn);
    }
    return new Attempt(files.snapshot(), "", missingReturn);
  }

  private static String diagnostics(List<Diagnostic<? extends JavaFileObject>> collected) {
    StringBuilder text = new StringBuilder();
    for (Diagnostic<? extends JavaFileObject> diagnostic : collected) {
      if (diagnostic.getKind() != Diagnostic.Kind.ERROR) continue;
      // The virtual source file is ours: drop the leading slash javac puts on its path.
      text.append(diagnostic.toString().trim().replace("/" + CLASS_NAME + ".java", CLASS_NAME + ".java")).append('\n');
    }
    return text.toString();
  }

  private static String classpath(ClassLoader parent, Path agentJar) {
    StringBuilder path = new StringBuilder(System.getProperty("java.class.path", ""));
    if (agentJar != null) path.append(File.pathSeparator).append(agentJar);
    if (parent instanceof URLClassLoader) {
      for (URL url : ((URLClassLoader) parent).getURLs()) {
        try {
          path.append(File.pathSeparator).append(Path.of(url.toURI()));
        } catch (Exception ignored) {
          // A URL that is not a file (jar inside a jar) cannot join a class path.
        }
      }
    }
    return path.toString();
  }

  private static final class Attempt {
    final Map<String, byte[]> classes;
    final String diagnostics;
    final boolean missingReturn;

    Attempt(Map<String, byte[]> classes, String diagnostics, boolean missingReturn) {
      this.classes = classes;
      this.diagnostics = diagnostics;
      this.missingReturn = missingReturn;
    }
  }

  private static final class Source extends SimpleJavaFileObject {
    private final String text;

    Source(String name, String text) {
      super(URI.create("string:///" + name), Kind.SOURCE);
      this.text = text;
    }

    @Override
    public CharSequence getCharContent(boolean ignoreEncodingErrors) {
      return text;
    }
  }

  private static final class Bytecode extends SimpleJavaFileObject {
    private final ByteArrayOutputStream bytes = new ByteArrayOutputStream();

    Bytecode(String name) {
      super(URI.create("bytes:///" + name), Kind.CLASS);
    }

    @Override
    public OutputStream openOutputStream() {
      return bytes;
    }

    byte[] toByteArray() {
      return bytes.toByteArray();
    }
  }

  private static final class MemoryFileManager extends ForwardingJavaFileManager<StandardJavaFileManager> {
    private final Map<String, Bytecode> outputs = new HashMap<>();

    MemoryFileManager(StandardJavaFileManager delegate) {
      super(delegate);
    }

    @Override
    public JavaFileObject getJavaFileForOutput(
        JavaFileManager.Location location, String className, JavaFileObject.Kind kind, FileObject sibling) {
      Bytecode bytecode = new Bytecode(className);
      outputs.put(className, bytecode);
      return bytecode;
    }

    Map<String, byte[]> snapshot() {
      Map<String, byte[]> classes = new HashMap<>();
      for (Map.Entry<String, Bytecode> entry : outputs.entrySet()) {
        classes.put(entry.getKey(), entry.getValue().toByteArray());
      }
      return classes;
    }
  }

  /**
   * The loader the snippet class is defined in.
   *
   * A snippet must see both sides: the game classes (the parent) and the agent's
   * own classes, which the game's loader does not know about. Asking the parent
   * first and the agent's loader second keeps the game authoritative without
   * identifying any loader by name.
   */
  private static final class CompiledLoader extends ClassLoader {
    private final Map<String, byte[]> classes;
    private final ClassLoader agent;

    CompiledLoader(ClassLoader parent, ClassLoader agent, Map<String, byte[]> classes) {
      super(parent);
      this.classes = classes;
      this.agent = agent;
    }

    @Override
    protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
      Class<?> loaded = findLoadedClass(name);
      if (loaded == null) {
        ClassLoader parent = getParent();
        if (parent != null) {
          try {
            loaded = parent.loadClass(name);
          } catch (ClassNotFoundException notInTheGame) {
            loaded = agent.loadClass(name);
          }
        } else {
          loaded = agent.loadClass(name);
        }
      }
      if (resolve) resolveClass(loaded);
      return loaded;
    }

    void defineAll() {
      for (Map.Entry<String, byte[]> entry : classes.entrySet()) {
        byte[] bytes = entry.getValue();
        defineClass(entry.getKey(), bytes, 0, bytes.length);
      }
    }
  }

  /** The loader that holds this agent's classes, whatever put them there. */
  private static ClassLoader agentLoader() {
    ClassLoader loader = RunContext.class.getClassLoader();
    return loader == null ? ClassLoader.getSystemClassLoader() : loader;
  }

  private static Class<?> load(Map<String, byte[]> classes, ClassLoader parent) throws CompileFailure {
    CompiledLoader loader = new CompiledLoader(parent, agentLoader(), classes);
    try {
      loader.defineAll();
      return Class.forName(CLASS_NAME, true, loader);
    } catch (Throwable error) {
      throw new CompileFailure("the snippet compiled but could not be loaded: " + trace(error));
    }
  }
}
