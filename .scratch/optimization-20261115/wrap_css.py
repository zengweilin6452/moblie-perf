"""一次性脚本：把 report.py 中 _CSS 的超长单行规则展开为多行声明（P1-03）。

只处理 _CSS 字符串区域内 >100 字符的行；语义不变，仅重排空白。
"""
import re
import sys

SRC = r"D:\workspace\claudecode-test\moblie-xn\src\mobile_perf\report.py"
LIMIT = 100

MEDIA_RE = re.compile(
    r"^(?P<head>@media[^{]+)\{\s*(?P<sel>[^{]+?)\s*\{(?P<decls>.*?)\}\s*\}\s*$"
)
RULE_RE = re.compile(r"^(?P<sel>[^{]+?)\s*\{(?P<decls>.*)\}\s*$")


def split_decls(decls: str) -> list[str]:
    parts = [p.strip() for p in decls.strip().split("; ") if p.strip()]
    out = []
    for part in parts:
        if not part.endswith(";"):
            part += ";"
        out.append(part)
    return out


def wrap_rule(indent: str, selector: str, decls: str, out: list[str]) -> None:
    # 所有 append 必须自带换行：writelines 按元素原样拼接
    out.append(indent + selector + " {\n")
    for decl in split_decls(decls):
        if len(indent + "  " + decl) <= LIMIT:
            out.append(indent + "  " + decl + "\n")
            continue
        # 单条声明仍超长：按逗号断行续行（font-family 等列表型值）
        pieces = [p.strip() + "," for p in decl.rstrip(";").split(",") if p.strip()]
        if len(pieces) < 2:
            out.append(indent + "  " + decl + "\n")
            continue
        pieces[-1] = pieces[-1].rstrip(",") + ";\n"
        for piece in pieces[:-1]:
            out.append(indent + "    " + piece + "\n")
        out.append(indent + "    " + pieces[-1] + "\n")
    out.append(indent + "}\n")


def transform_line(line: str, out: list[str]) -> None:
    stripped = line.rstrip("\n")
    if len(stripped) <= LIMIT:
        out.append(line)
        return
    m = MEDIA_RE.match(stripped)
    if m:
        out.append(m.group("head").rstrip() + " {\n")
        wrap_rule("  ", m.group("sel"), m.group("decls"), out)
        out.append("}\n")
        return
    m = RULE_RE.match(stripped)
    if m:
        wrap_rule("", m.group("sel"), m.group("decls"), out)
        return
    # 已是多行规则内的裸声明行：按逗号续行（不改变缩进层级）
    decl_match = re.match(r"^(\s*)(\S.*)$", stripped)
    if decl_match and stripped.rstrip().endswith(";") and "," in stripped:
        indent = decl_match.group(1)
        pieces = [
            p.strip() + ","
            for p in stripped.rstrip()[:-1].split(",")
            if p.strip()
        ]
        pieces[-1] = pieces[-1].rstrip(",") + ";\n"
        for piece in pieces[:-1]:
            out.append(indent + "  " + piece + "\n")
        out.append(indent + "  " + pieces[-1] + "\n")
        return
    # 未识别形态：保持原样（由人工检查）
    out.append(line)


def main() -> int:
    with open(SRC, encoding="utf-8") as fh:
        lines = fh.readlines()

    start = end = None
    for i, line in enumerate(lines):
        if start is None and line.startswith('_CSS = """'):
            start = i + 1
        elif start is not None and line.rstrip("\n").endswith('"""') and i > start:
            end = i  # 闭合行本身不处理
            break
    if start is None or end is None:
        print("ERROR: _CSS region not found")
        return 1

    braces_before = sum(line.count("{") - line.count("}") for line in lines[start:end])

    out: list[str] = []
    region_out: list[str] = []
    for i, line in enumerate(lines):
        if start <= i < end:
            transform_line(line, region_out)
        else:
            out.append(line)
    out[start:start] = region_out

    braces_after = sum(line.count("{") - line.count("}") for line in region_out)
    if braces_before != braces_after:
        print(f"ERROR: brace balance changed {braces_before} -> {braces_after}")
        return 1
    joined = "".join(region_out).splitlines()
    over = [l for l in joined if len(l.rstrip()) > LIMIT]
    if over:
        print("ERROR: still-too-long lines remain:")
        for l in over:
            print(" ", l.rstrip())
        return 1

    with open(SRC, "w", encoding="utf-8", newline="") as fh:
        fh.writelines(out)
    print(f"OK: transformed lines {start + 1}-{end + 1}, braces {braces_before} kept")
    return 0


if __name__ == "__main__":
    sys.exit(main())
