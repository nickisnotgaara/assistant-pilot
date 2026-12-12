"""Read a bounded local Drive download without opening external references."""
import json
from pathlib import Path
import resource
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile

resource.setrlimit(resource.RLIMIT_AS, (512 << 20, 512 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
resource.setrlimit(resource.RLIMIT_FSIZE, (16 << 20, 16 << 20))
file = Path(sys.argv[1])
if file.stat().st_size > 12_000_000:
    raise ValueError("size")


def text():
    if file.suffix == ".pdf":
        subprocess.run(["pdftotext", "-f", "1", "-l", "30", str(file), str(file.with_suffix(".txt"))],
                       check=True, timeout=8, stderr=subprocess.DEVNULL)
        return file.with_suffix(".txt").read_text()[:16001]
    if file.suffix == ".txt":
        return file.read_text(encoding="utf-8-sig", errors="replace")[:16001]
    with zipfile.ZipFile(file) as z:
        if sum(f.file_size for f in z.infolist()) > 48_000_000:
            raise ValueError("compressed size")
        if file.suffix == ".docx":
            document = ET.fromstring(z.read("word/document.xml"))
            return "\n".join("".join(n.text or "" for n in p.findall(".//{*}t"))
                             for p in document.findall(".//{*}p"))
    if file.suffix == ".xlsx":
        import openpyxl
        book = openpyxl.load_workbook(file, read_only=True, data_only=True, keep_links=False)
        output = []
        for sheet in book.worksheets[:5]:
            output.append(sheet.title)
            for row in sheet.iter_rows(max_row=100, max_col=20, values_only=True):
                line = "\t".join("" if v is None else str(v)[:300] for v in row).rstrip()
                if line:
                    output.append(line)
        return "\n".join(output)
    raise ValueError("unsupported format")


result = text()
print(json.dumps({"text": result[:16000], "truncated": len(result) > 16000,
                  "scope": {".pdf": "страницы 1–30", ".xlsx": "первые 5 листов, A1:T100"}.get(file.suffix)},
                 ensure_ascii=False))
