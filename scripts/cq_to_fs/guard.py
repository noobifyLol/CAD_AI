"""Checks CadQuery code written by a language model before it runs.

The code comes from a model that read a user's prompt, so it is treated as untrusted: only
`import cadquery as cq` and `math` may be imported, nothing that starts with an underscore may
be named or reached (no __class__ / __subclasses__ escapes), nothing that reads or writes
files (exporters, importers, save, ...) may be called, and the code runs with a short list of
builtins. Use it together with a time limit and a process without secrets or network.
"""
import ast
import math

ALLOWED_MODULES = {"cadquery", "math"}
SAFE_BUILTINS = {
    name: __builtins__[name] if isinstance(__builtins__, dict) else getattr(__builtins__, name)
    for name in (
        "abs", "all", "any", "bool", "dict", "divmod", "enumerate", "filter", "float", "int",
        "isinstance", "len", "list", "map", "max", "min", "pow", "print", "range", "reversed",
        "round", "set", "sorted", "str", "sum", "tuple", "zip",
        "ArithmeticError", "AssertionError", "AttributeError", "Exception", "IndexError", "KeyError", "NameError", "RuntimeError", "StopIteration", "TypeError", "ValueError", "ZeroDivisionError",
    )
}
# Attribute names that touch files, the network or the interpreter.
FORBIDDEN_WORDS = ("export", "import", "save", "load", "dump", "write", "read", "open", "file", "path", "system", "exec", "eval", "compile", "global", "frame", "code", "builtin")


class UnsafeCode(Exception):
    pass


def check(code):
    """Raises UnsafeCode when the code does anything beyond building geometry."""
    try:
        tree = ast.parse(code)
    except SyntaxError as err:
        raise UnsafeCode(f"not valid Python: {err.msg} (line {err.lineno})") from None
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] not in ALLOWED_MODULES or "." in alias.name:
                    raise UnsafeCode(f"import {alias.name} is not allowed (only cadquery and math)")
        elif isinstance(node, ast.ImportFrom):
            if node.level or (node.module or "").split(".")[0] not in ALLOWED_MODULES or "." in (node.module or ""):
                raise UnsafeCode(f"from {node.module} import ... is not allowed (only cadquery and math)")
            for alias in node.names:
                if alias.name == "*" or alias.name.startswith("_"):
                    raise UnsafeCode("star or private imports are not allowed")
        elif isinstance(node, ast.Attribute):
            low = node.attr.lower()
            if node.attr.startswith("_") or any(word in low for word in FORBIDDEN_WORDS):
                raise UnsafeCode(f".{node.attr} is not allowed")
        elif isinstance(node, ast.Name):
            if node.id.startswith("__") or node.id in ("getattr", "setattr", "delattr", "globals", "locals", "vars", "type", "object", "super", "open", "exec", "eval", "compile", "input", "breakpoint", "help", "exit", "quit", "memoryview", "bytearray", "bytes"):
                raise UnsafeCode(f"{node.id} is not allowed")
        elif isinstance(node, (ast.Global, ast.Nonlocal, ast.AsyncFunctionDef, ast.Await, ast.AsyncFor, ast.AsyncWith, ast.With, ast.ClassDef, ast.Lambda, ast.Yield, ast.YieldFrom)):
            if isinstance(node, ast.Lambda):
                continue  # small lambdas (sorted keys, cutEach) are harmless once names are checked
            raise UnsafeCode(f"{type(node).__name__} statements are not allowed")
    return tree


def run(code, extra_globals=None):
    """Checks the code, runs it with the safe builtins and returns its namespace."""
    check(code)
    import cadquery as cq
    scope = {"__builtins__": dict(SAFE_BUILTINS), "cq": cq, "cadquery": cq, "math": math}
    scope["__builtins__"]["__import__"] = _import_allowed
    if extra_globals:
        scope.update(extra_globals)
    exec(compile(code, "<model code>", "exec"), scope)
    return scope


def _import_allowed(name, globals=None, locals=None, fromlist=(), level=0):
    if level or name.split(".")[0] not in ALLOWED_MODULES:
        raise ImportError(f"import {name} is not allowed")
    return __import__(name, globals, locals, fromlist, level)
