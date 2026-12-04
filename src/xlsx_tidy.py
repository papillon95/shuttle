# -*- coding: utf-8 -*-
"""
Shuttle 生成表格后的排版整理（保守，不改数据）：
- 列宽按内容算（中文按两个字宽），解决「#####」和一列特别宽、一列特别窄
- 表头（每个工作表第一个像表头的行）没设样式就加粗、加底色、居中、自动换行，并冻结在表头下面
- 数字没设格式的：整数加千分位
- 很长的说明文字（比表格还宽）自动换行，不撑大列宽
用法：python xlsx_tidy.py 文件1.xlsx [文件2.xlsx ...]；每个文件输出一行 ok / skip / error 说明
"""
import sys, os, tempfile, shutil, unicodedata

try:
    import openpyxl
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.utils import get_column_letter
except Exception:
    print("skip: no openpyxl")
    sys.exit(0)


def disp_width(s):
    w = 0
    for ch in s:
        w += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return w


def shown(cell):
    v = cell.value
    if v is None:
        return ""
    fmt = cell.number_format or "General"
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, (int, float)):
        if "%" in fmt:
            dec = fmt.split(".")[1].count("0") if "." in fmt else 0
            return f"{v * 100:.{dec}f}%"
        if "," in fmt or (isinstance(v, int) and abs(v) >= 1000):
            dec = fmt.split(".")[1].count("0") if "." in fmt else (0 if float(v).is_integer() else 2)
            return f"{v:,.{dec}f}"
        return str(round(v, 4)) if isinstance(v, float) else str(v)
    s = str(v)
    if s.startswith("="):
        return "0" * 10  # 公式算不出值，按 10 位数估
    return s


def merged_multi_col(ws):
    cells = set()
    for r in ws.merged_cells.ranges:
        if r.max_col > r.min_col:
            for row in range(r.min_row, r.max_row + 1):
                for col in range(r.min_col, r.max_col + 1):
                    cells.add((row, col))
    return cells


def has_style(cell):
    f = cell.fill
    filled = f is not None and f.fill_type not in (None, "none")
    return filled or (cell.font is not None and cell.font.b)


def tidy_sheet(ws):
    if ws.max_row < 1 or ws.max_column < 1 or ws.max_row * ws.max_column > 400000:
        return False
    changed = False
    skip = merged_multi_col(ws)
    max_col = ws.max_column
    # 表头：前 5 行里第一个「非空格子 ≥ 一半列、都是文字」的行
    header = None
    for r in range(1, min(ws.max_row, 5) + 1):
        vals = [ws.cell(r, c).value for c in range(1, max_col + 1)]
        filled = [v for v in vals if v not in (None, "")]
        if len(filled) >= max(2, (max_col + 1) // 2) and all(isinstance(v, str) for v in filled):
            header = r
            break
    # 表格主体的列数：表头那行最后一个非空格子
    body_cols = max_col
    if header:
        body_cols = max(c for c in range(1, max_col + 1) if ws.cell(header, c).value not in (None, "")) or max_col
    # 列宽
    for c in range(1, max_col + 1):
        need = 0
        for r in range(1, ws.max_row + 1):
            if (r, c) in skip:
                continue
            cell = ws.cell(r, c)
            s = shown(cell)
            if not s:
                continue
            w = max(disp_width(line) for line in s.split("\n"))
            # 说明文字（比整张表还长、在表格右边或下面）：不撑列宽，改成换行
            if w > 50 and (header is None or r > header) and (c == 1 or c > body_cols) and not isinstance(cell.value, (int, float)):
                continue
            if header and r == header:
                w = min(w, 24)  # 表头太长就换行，不撑太宽
            need = max(need, w)
        if not need:
            continue
        bold = 1.1
        target = min(60, max(6, need * bold + 2))
        letter = get_column_letter(c)
        cur = ws.column_dimensions[letter].width
        # 太窄（会显示 #####、文字被截断）就加宽；比需要的宽很多（一列特别宽）就收窄
        if cur is None or cur < target - 0.5 or cur > target * 1.8 + 4:
            ws.column_dimensions[letter].width = round(target, 1)
            changed = True
    # 表头样式（AI 没设样式时才加）
    if header:
        cells = [ws.cell(header, c) for c in range(1, body_cols + 1)]
        if not any(has_style(x) for x in cells):
            thin = Side(style="thin", color="BFC7D5")
            for x in cells:
                x.font = Font(bold=True, color="FFFFFF")
                x.fill = PatternFill("solid", fgColor="1F4E79")
                x.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
                x.border = Border(left=thin, right=thin, top=thin, bottom=thin)
            changed = True
        else:
            for x in cells:
                if x.alignment is None or not x.alignment.wrap_text:
                    a = x.alignment
                    x.alignment = Alignment(horizontal=a.horizontal or "center", vertical=a.vertical or "center", wrap_text=True)
                    changed = True
        if ws.freeze_panes is None:
            ws.freeze_panes = ws.cell(header + 1, 1)
            changed = True
    # 数字格式：没设格式的整数加千分位
    for row in ws.iter_rows(min_row=(header or 0) + 1, max_row=ws.max_row, max_col=body_cols):
        for cell in row:
            if isinstance(cell.value, int) and not isinstance(cell.value, bool) and abs(cell.value) >= 1000 and (cell.number_format or "General") == "General":
                cell.number_format = "#,##0"
                changed = True
    # 表格下面很长的说明文字：右边格子都空着就合并到表格那么宽、自动换行，并按字数调行高（不撑大第一列）
    if header and body_cols >= 2:
        total = sum((ws.column_dimensions[get_column_letter(c)].width or 8.43) for c in range(1, body_cols + 1))
        for r in range(header + 1, ws.max_row + 1):
            cell = ws.cell(r, 1)
            if not isinstance(cell.value, str) or (r, 1) in skip:
                continue
            w = disp_width(cell.value)
            if w <= total or any(ws.cell(r, c).value not in (None, "") for c in range(2, body_cols + 1)):
                continue
            ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=body_cols)
            cell.alignment = Alignment(wrap_text=True, vertical="top", horizontal="left")
            lines = int(w / max(total - 2, 10)) + 1
            ws.row_dimensions[r].height = 15 * lines + 3
            changed = True
    return changed


def tidy(path):
    wb = openpyxl.load_workbook(path)
    changed = False
    for ws in wb.worksheets:
        changed = tidy_sheet(ws) or changed
    if not changed:
        return "unchanged"
    fd, tmp = tempfile.mkstemp(suffix=".xlsx", dir=os.path.dirname(path) or ".")
    os.close(fd)
    try:
        wb.save(tmp)
        openpyxl.load_workbook(tmp)  # 能重新打开才替换
        shutil.copymode(path, tmp)  # 临时文件默认只有本人可读，保留原文件的权限
        shutil.move(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return "ok"


if __name__ == "__main__":
    for p in sys.argv[1:]:
        try:
            print(f"{tidy(p)}: {p}")
        except Exception as e:
            print(f"error: {p}: {e}")
