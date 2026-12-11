"""Call 1: read the supplier document.

The model only reads. It never chooses accounts, decides whether IVA is
deductible or computes withholding: those are rules in resolve.py, so they are
the same every time and can be checked.
"""

import base64
import hashlib
import os

import frappe

from isoft_expense_ai.ai.llm import AIError, call_json

PDF_TYPES = {".pdf": "application/pdf"}
IMAGE_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif"}

DOC_TYPES = ["FT", "FR", "FS", "NC", "ND", "VD", "Recibo", "Other"]


def _nullable(t):
    return {"anyOf": [{"type": t}, {"type": "null"}]}


LINE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["description", "qty", "net_amount", "iva_rate", "iva_amount"],
    "properties": {
        "description": {"type": "string"},
        "qty": _nullable("number"),
        "net_amount": {"type": "number"},
        "iva_rate": _nullable("number"),
        "iva_amount": _nullable("number"),
    },
}

DOC_IN_FILE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["invoice_no", "grand_total", "invoice_date", "copy_label"],
    "properties": {
        "invoice_no": _nullable("string"),
        "grand_total": _nullable("number"),
        "invoice_date": _nullable("string"),
        "copy_label": _nullable("string"),
    },
}

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "is_supplier_document", "multiple_documents", "doc_type", "supplier_name", "supplier_nif",
        "customer_name", "customer_nif", "invoice_no", "invoice_date", "currency", "lines",
        "net_total", "iva_total", "withholding_amount", "grand_total", "global_discount",
        "unreadable_fields", "notes", "documents_in_file",
    ],
    "properties": {
        "is_supplier_document": {"type": "boolean"},
        "multiple_documents": {"type": "boolean"},
        "doc_type": {"type": "string", "enum": DOC_TYPES},
        "supplier_name": {"type": "string"},
        "supplier_nif": _nullable("string"),
        "customer_name": _nullable("string"),
        "customer_nif": _nullable("string"),
        "invoice_no": _nullable("string"),
        "invoice_date": _nullable("string"),
        "currency": {"type": "string"},
        "lines": {"type": "array", "items": LINE_SCHEMA},
        "net_total": _nullable("number"),
        "iva_total": _nullable("number"),
        "withholding_amount": _nullable("number"),
        "grand_total": _nullable("number"),
        "global_discount": _nullable("number"),
        "unreadable_fields": {"type": "array", "items": {"type": "string"}},
        "notes": {"type": "string"},
        "documents_in_file": {"type": "array", "items": DOC_IN_FILE_SCHEMA},
    },
}

SYSTEM = """You read supplier documents (invoices and receipts) for a company in Angola and copy what is printed on them into JSON. You copy; you do not decide accounting treatment.

How Angolan documents look:
- Document type codes: FT = Factura, FR = Factura-Recibo, FS = Factura Simplificada, NC = Nota de Crédito, ND = Nota de Débito, VD = Venda a Dinheiro, Recibo = receipt without invoice. An invoice from a foreign supplier ("Invoice", "Facture", "Rechnung") is FT, even without an Angolan series or NIF. Use Other for anything else (a quote, a delivery note, a bank slip).
- The invoice number usually starts with the type code and series, for example "FR FR89/9401 2026" or "FT FT6126P69939N/13". Copy it exactly as printed, keeping letters, slashes and spaces.
- NIF is the tax number. The supplier's NIF is near the supplier's name and logo; the customer's (adquirente) NIF is in the customer block. Copy digits and letters only, without spaces or the word NIF.
- Amounts use dots for thousands and a comma for decimals: "1.234.567,89" is 1234567.89. Return plain numbers.
- Dates are usually day first: 05-11-2026 or 05/11/2026 is 2026-11-05. Return YYYY-MM-DD.
- Currency: Kwanza appears as Kz, AKZ or AOA; return "AOA". Return USD or EUR when the document is in those.
- IVA rates are 14, 7, 5 or 0. A 0 rate usually has an exemption code (M00, M10, ...). "Retenção na fonte" or "Retenção" (often 6,5%) is withholding: put its amount in withholding_amount and never inside iva.

What to return:
- One entry in lines per printed line. net_amount is the line amount WITHOUT IVA. If only a price with IVA is printed, remove the IVA using the line's rate. iva_amount is that line's IVA when it can be worked out, else null.
- net_total = total without IVA ("Total Ilíquido", "Base tributável", "Total s/ IVA"), iva_total = total IVA, grand_total = the document total ("Total", "Total a pagar") as printed.
- global_discount = a discount printed on the document total rather than on a line ("Desconto global", "Desconto financeiro"), as a positive amount without IVA; null when there is none. Keep the lines as printed, before that discount.
- is_supplier_document is false when the file is not an invoice or receipt from a supplier. A proforma ("Factura Proforma"), a quote ("Orçamento", "Cotação"), an order or a delivery note is NOT a supplier document: return false and doc_type Other.
- documents_in_file lists every invoice or receipt in the file, in order, one entry per document, INCLUDING printed copies of the same invoice (marked Original, Duplicado, Triplicado, 2ª Via, Cópia): its invoice_no, grand_total, invoice_date and copy_label (the copy mark as printed, or null). A file with one invoice has one entry.
- multiple_documents is true only when the file holds more than one DIFFERENT invoice; copies of the same invoice do not count. The other fields describe the first invoice, unless the request names the one to read.
- When a value cannot be read with confidence, return null and name the field in unreadable_fields. Never guess a NIF, an invoice number or an amount.
- notes: one short sentence about anything unusual (handwritten, partly cut off, foreign supplier, credit note), or an empty string."""


def file_bytes(file_url):
    """Bytes of an attached file, straight from disk (File.get_content may return text)."""
    name = frappe.db.get_value("File", {"file_url": file_url}, "name")
    if not name:
        raise AIError("The attached file %s was not found." % file_url)
    path = frappe.get_doc("File", name).get_full_path()
    with open(path, "rb") as f:
        return f.read()


def content_block(file_url, data):
    ext = os.path.splitext((file_url or "").lower())[1]
    b64 = base64.standard_b64encode(data).decode("ascii")
    if ext in PDF_TYPES:
        return {"type": "document", "source": {"type": "base64", "media_type": PDF_TYPES[ext], "data": b64}}
    if ext in IMAGE_TYPES:
        return {"type": "image", "source": {"type": "base64", "media_type": IMAGE_TYPES[ext], "data": b64}}
    raise AIError("Only PDF and image files (JPG, PNG, WEBP) can be read. This file is %s." % (ext or "unknown"))


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def extract(settings, file_url, data=None, hint=None, usage=None):
    """Return (data, meta, file_hash). ``data`` overrides reading the file (used by the accuracy test);
    ``hint`` is added to the request when a first reading did not add up; ``usage`` is for the cost log."""
    data = data if data is not None else file_bytes(file_url)
    limit = int(settings.max_file_mb or 20) * 1024 * 1024
    if len(data) > limit:
        raise AIError("The file is %.1f MB; the limit is %s MB." % (len(data) / 1048576.0, settings.max_file_mb))
    block = content_block(file_url, data)
    content = [block, {"type": "text", "text": "Read this supplier document." + ("\n\n" + hint if hint else "")}]
    result, meta = call_json(settings, [{"type": "text", "text": SYSTEM}], content, SCHEMA, max_tokens=16000,
                             usage=usage)
    return result, meta, sha256(data)
