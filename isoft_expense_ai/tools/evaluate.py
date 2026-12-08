"""Accuracy test: run past expense Journal Entries' attached PDFs through the
pipeline and compare with what the accountant booked. Creates nothing.

Run from the bench's sites folder:

    ../env/bin/python ../apps/isoft_expense_ai/isoft_expense_ai/tools/evaluate.py \
        --site erp-testing.itec.ao --limit 30 [--files-dir /path/to/exported/files] [--out report.csv]

--files-dir is for a site restored without its attachments: files are looked
up there by file name. Each document costs one or two API calls.
Rules are switched off and supplier history stops the day before each entry,
so no entry is scored against itself or against what was learned later.
"""

import argparse
import csv
import os
import sys
import time
from collections import Counter


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site", required=True)
    ap.add_argument("--limit", type=int, default=30)
    ap.add_argument("--from-date", default="2026-01-01")
    ap.add_argument("--files-dir")
    ap.add_argument("--out", default="expense_ai_eval.csv")
    a = ap.parse_args()

    import frappe
    frappe.init(site=a.site, sites_path="."); frappe.connect()
    frappe.set_user("Administrator")
    from frappe.utils import flt
    from isoft_expense_ai.ai import classify, extract, resolve
    from isoft_expense_ai.ai.llm import AIError
    from isoft_expense_ai.ai.settings import get_settings

    settings = get_settings()
    company = settings.company
    allowed = {r.account for r in settings.accounts}
    resolve.load_rules = lambda company: []  # history and AI only

    entries = frappe.db.sql(
        """select je.name, je.posting_date, je.cheque_no, je.total_debit, f.file_url, f.file_name
           from `tabJournal Entry` je
           join tabFile f on f.attached_to_doctype = 'Journal Entry' and f.attached_to_name = je.name
                and lower(f.file_name) like '%%.pdf'
           where je.docstatus = 1 and je.company = %s and je.posting_date >= %s
             and exists (select 1 from `tabJournal Entry Account` x where x.parent = je.name and x.account in %s)
           group by je.name order by je.posting_date desc limit %s""",
        (company, a.from_date, tuple(allowed) or ("",), a.limit), as_dict=True)
    print("%s entries with a PDF on %s since %s" % (len(entries), a.site, a.from_date))

    rows, tokens = [], Counter()
    for e in entries:
        lines = frappe.get_all("Journal Entry Account", filters={"parent": e.name},
                               fields=["account", "debit", "credit", "party_type", "party"])
        expected = Counter(l.account for l in lines if l.account in allowed and flt(l.debit))
        exp_iva = sum(flt(l.debit) for l in lines if (l.account or "").startswith("3452"))
        exp_wh = sum(flt(l.credit) for l in lines if (l.account or "").split(" ")[0] in ("3433", "3432"))
        exp_supplier = next((l.party for l in lines if l.party_type == "Supplier"), None)

        path = frappe.get_doc("File", {"file_url": e.file_url, "attached_to_name": e.name}).get_full_path()
        if not os.path.exists(path) and a.files_dir:
            path = os.path.join(a.files_dir, e.file_name)
        if not os.path.exists(path):
            rows.append({"entry": e.name, "result": "file missing"}); continue
        with open(path, "rb") as f:
            data_bytes = f.read()

        doc = frappe.new_doc("Expense Document")
        doc.name, doc.company, doc.file = "EVAL", company, e.file_url
        try:
            data, meta, _hash = extract.extract(settings, e.file_url, data=data_bytes)
            tokens["in"] += meta["input_tokens"]; tokens["out"] += meta["output_tokens"]
            resolve.apply_extraction(doc, data)
            resolve.find_supplier(doc)
            resolve.check_amounts(doc, data.get("customer_nif"), data.get("customer_name"))
            history = resolve.supplier_history(company, doc.supplier, settings.history_months, before=e.posting_date)
            unresolved = resolve.choose_accounts(doc, settings, history)
            if unresolved:
                meta2, _w = classify.classify(settings, doc, unresolved, history[1])
                if meta2:
                    tokens["in"] += meta2["input_tokens"]; tokens["out"] += meta2["output_tokens"]
            resolve.apply_withholding(doc, settings)
        except AIError as err:
            rows.append({"entry": e.name, "result": "AI error: %s" % err}); continue

        got = Counter(l.account for l in doc.lines if l.account)
        matched = sum((got & expected).values())
        rows.append({
            "entry": e.name, "date": str(e.posting_date), "result": "ok",
            "accounts_expected": "; ".join("%s x%s" % (k.split(" - ")[0], v) for k, v in expected.items()),
            "accounts_got": "; ".join("%s x%s" % (k.split(" - ")[0], v) for k, v in got.items()),
            "account_right": int(set(got) == set(expected)),
            "lines_matched": matched, "lines_expected": sum(expected.values()),
            "sources": ",".join(sorted({l.account_source or "" for l in doc.lines})),
            "supplier_right": int(bool(exp_supplier) and doc.supplier == exp_supplier) if exp_supplier else "",
            "invoice_no_right": int(bool(doc.invoice_no) and resolve.norm_ref(doc.invoice_no) in resolve.norm_ref(e.cheque_no)),
            "total_right": int(abs(flt(doc.grand_total) - flt(e.total_debit)) <= resolve.tolerance(e.total_debit)
                               or abs(flt(doc.net_total) + flt(doc.iva_total) - flt(e.total_debit)) <= resolve.tolerance(e.total_debit)),
            "iva_right": int(abs(flt(doc.iva_total) * (1 if doc.is_valid_tax_invoice else 0) - exp_iva) <= resolve.tolerance(exp_iva)),
            "withholding_right": int(abs(flt(doc.withholding_total) - exp_wh) <= resolve.tolerance(exp_wh)),
            "read_supplier": doc.supplier_name_read, "read_invoice_no": doc.invoice_no,
            "read_total": doc.grand_total, "booked_total": e.total_debit,
        })
        print("%-14s %-4s accounts %s->%s" % (e.name, "OK" if rows[-1]["account_right"] else "--",
                                              rows[-1]["accounts_expected"], rows[-1]["accounts_got"]))
        time.sleep(0.5)

    frappe.db.rollback()
    keys = sorted({k for r in rows for k in r})
    with open(a.out, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keys); w.writeheader(); w.writerows(rows)

    ok = [r for r in rows if r.get("result") == "ok"]
    def share(key):
        vals = [r[key] for r in ok if r.get(key) != ""]
        return "%s/%s" % (sum(vals), len(vals))
    print("\nRead: %s of %s (others: missing file or AI error)" % (len(ok), len(rows)))
    for key in ("account_right", "supplier_right", "invoice_no_right", "total_right", "iva_right", "withholding_right"):
        print("  %-18s %s" % (key, share(key)))
    print("  lines matched      %s/%s" % (sum(r["lines_matched"] for r in ok), sum(r["lines_expected"] for r in ok)))
    print("Tokens: %s in, %s out. Report: %s" % (tokens["in"], tokens["out"], os.path.abspath(a.out)))


if __name__ == "__main__":
    sys.exit(main())
