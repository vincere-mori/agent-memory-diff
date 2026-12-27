import ast
import json
import sys

rows = []


def visit(node, parents):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        parents = [*parents, node.name]
        if not isinstance(node, ast.ClassDef):
            rows.append({
                "name": ".".join(parents),
                "start": min([node.lineno, *(d.lineno for d in node.decorator_list)]),
                "end": node.end_lineno,
            })

    for child in ast.iter_child_nodes(node):
        visit(child, parents)


try:
    visit(ast.parse(sys.stdin.read()), [])
except SyntaxError as error:
    sys.exit(f"Python parse error on line {error.lineno}: {error.msg}")

print(json.dumps(rows))
