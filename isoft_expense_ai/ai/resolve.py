"""Everything after reading that does not need the model.

Supplier by NIF, duplicate checks, arithmetic, whether IVA is deductible,
withholding, and the account for each line from rules or supplier history.
Lines left without an account here go to classify.py.
"""

import re
import unicodedata
from collections import Counter

import frappe
from frappe.utils import add_months, flt, getdate, nowdate

VALID_IVA_RATES = (0, 5, 7, 14)
TAX_INVOICE_TYPES = ("FT", "FR", "FS", "ND")
KWANZA = ("AOA", "AKZ", "KZ", "KWANZA")


# --- small helpers ---------------------------------------------------------

def norm_nif(value):
    return re.sub(r"[^0-9A-Z]", "", (value or "").upper())


def norm_text(value):
    text = unicodedata.normalize("NFKD", value or "")
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", text).strip().lower()


def norm_ref(value):
    return re.sub(r"\s+", "", (value or "").upper())


def tolerance(amount):
    return max(1.0, abs(flt(amount)) * 0.005)


def fmt(amount):
    return frappe.format_value(flt(amount), {"fieldtype": "Float", "precision": 2})


# --- 1. copy what was read onto the document ------------------------------

def apply_extraction(doc, data):
    warnings = []
    company_currency = frappe.get_cached_value("Company", doc.company, "default_currency")

    doc.supplier_name_read = (data.get("supplier_name") or "").strip()[:140]
    doc.supplier_nif = norm_nif(data.get("supplier_nif")) or None
    doc.invoice_no = re.sub(r"\s+", " ", (data.get("invoice_no") or "")).strip() or None
    doc.doc_type = data.get("doc_type") if data.get("doc_type") in ("FT", "FR", "FS", "NC", "ND", "VD", "Recibo", "Other") else "Other"

    doc.invoice_date = None
    if data.get("invoice_date"):
        try:
            doc.invoice_date = getdate(data["invoice_date"])
        except Exception:
            warnings.append("The invoice date could not be read (%s)." % data["invoice_date"])

    currency = (data.get("currency") or "").upper().strip()
    if not currency or currency in KWANZA:
        doc.currency = company_currency
    elif frappe.db.exists("Currency", currency):
        doc.currency = currency
    else:
        doc.currency = company_currency
        warnings.append("Currency %s is not set up; check the currency." % currency)

    doc.net_total = flt(data.get("net_total"))
    doc.iva_total = flt(data.get("iva_total"))
    doc.withholding_on_invoice = flt(data.get("withholding_amount"))
    doc.grand_total = flt(data.get("grand_total"))

    doc.set("lines", [])
    for line in data.get("lines") or []:
        doc.append("lines", {
            "description": (line.get("description") or "").strip()[:1000],
            "qty": flt(line.get("qty")) or None,
            "net_amount": flt(line.get("net_amount")),
            "iva_rate": flt(line.get("iva_rate")) if line.get("iva_rate") is not None else None,
            "iva_amount": flt(line.get("iva_amount")) if line.get("iva_amount") is not None else None,
        })

    # A document read with no lines still needs one line to carry the account.
    if not doc.lines and doc.net_total:
        doc.append("lines", {"description": doc.supplier_name_read or "Expense",
                             "net_amount": doc.net_total, "iva_amount": doc.iva_total})
        warnings.append("No lines could be read; one line with the net total was added.")

    if not data.get("is_supplier_document"):
        warnings.append("This does not look like a supplier invoice or receipt.")
    if data.get("multiple_documents"):
        warnings.append("The file holds more than one document; only the first was read. Upload the others separately.")
    if doc.doc_type == "NC":
        warnings.append("This is a credit note. Book it by hand as a return against the original invoice.")
    unreadable = [f for f in (data.get("unreadable_fields") or []) if f]
    if unreadable:
        warnings.append("Could not read: %s." % ", ".join(unreadable))
    if data.get("notes"):
        warnings.append("Note from the reading: %s" % data["notes"])
    return warnings


# --- 2. supplier -------------------------------------------------------------

def find_supplier(doc):
    warnings = []
    doc.supplier = None
    if doc.supplier_nif:
        rows = frappe.db.sql(
            """select name from tabSupplier
               where disabled = 0 and tax_id is not null and tax_id != ''
                 and upper(replace(replace(replace(replace(tax_id, ' ', ''), '-', ''), '.', ''), '/', '')) = %s
               order by modified desc""",
            doc.supplier_nif)
        if rows:
            doc.supplier = rows[0][0]
            if len(rows) > 1:
                warnings.append("%s suppliers share NIF %s; %s was chosen."
                                % (len(rows), doc.supplier_nif, doc.supplier))
            return warnings
    match = _supplier_by_name(doc.supplier_name_read, doc.supplier_nif)
    if match:
        doc.supplier, tax_id = match
        if doc.supplier_nif and tax_id:
            warnings.append("Supplier found by name: the NIF was read as %s but %s has NIF %s. "
                            "Check the NIF on the document." % (doc.supplier_nif, doc.supplier, tax_id))
        else:
            warnings.append("Supplier found by name only (NIF %s is not on the supplier)." % doc.supplier_nif
                            if doc.supplier_nif else "Supplier found by name (no NIF could be read on the document).")
        return warnings
    warnings.append("No supplier with NIF %s. Choose the supplier or create it first."
                    % (doc.supplier_nif or "(not read)"))
    return warnings


LEGAL_WORDS = {"lda", "limitada", "sa", "su", "ltd", "ltda", "sarl", "unipessoal", "e", "&"}


def norm_name(value):
    """Supplier name without accents, punctuation and legal form: "UNITEL, S.A." -> "unitel"."""
    text = re.sub(r"[^a-z0-9 ]", " ", norm_text(value).replace(".", ""))
    return " ".join(w for w in text.split() if w not in LEGAL_WORDS)


def _nif_distance(a, b):
    if not a or not b or len(a) != len(b):
        return 99
    return sum(1 for x, y in zip(a, b) if x != y)


def _supplier_by_name(name_read, nif_read):
    """(supplier, tax_id) when exactly one supplier has the same name once the
    legal form and punctuation are ignored. A photo can blur a NIF digit, so a
    near-identical NIF (at most 3 characters off) also counts for the same name."""
    key = norm_name(name_read)
    if not key:
        return None
    rows = frappe.db.sql(
        "select name, supplier_name, ifnull(tax_id, '') from tabSupplier where disabled = 0", as_list=True)
    same = [(n, t) for n, sn, t in rows if norm_name(sn) == key or norm_name(n) == key]
    if len(same) > 1 and nif_read:
        near = [(n, t) for n, t in same if _nif_distance(norm_nif(t), nif_read) <= 3]
        same = near or same
    if len(same) == 1:
        return same[0]
    if not same and nif_read:
        # Different name spelling but almost the same NIF and a shared first word.
        first = key.split()[0]
        near = [(n, t) for n, sn, t in rows if _nif_distance(norm_nif(t), nif_read) <= 2
                and first in norm_name(sn).split()]
        if len(near) == 1:
            return near[0]
    return None


# --- 3. duplicates -------------------------------------------------------------

def find_duplicates(doc):
    """Return (is_duplicate, warnings). A duplicate blocks the draft unless forced."""
    warnings = []
    duplicate = False

    if doc.file_hash:
        same = frappe.db.get_value("Expense Document",
                                   {"file_hash": doc.file_hash, "name": ("!=", doc.name)}, "name")
        if same:
            duplicate = True
            warnings.append("The same file was already uploaded as %s." % same)

    if doc.invoice_no:
        ref = norm_ref(doc.invoice_no)
        if doc.supplier:
            pi = frappe.db.sql(
                """select name from `tabPurchase Invoice`
                   where company = %s and supplier = %s and docstatus < 2
                     and replace(upper(bill_no), ' ', '') = %s""",
                (doc.company, doc.supplier, ref))
            if pi:
                duplicate = True
                warnings.append("Already booked: Purchase Invoice %s has this supplier and invoice number." % pi[0][0])
            other = frappe.db.sql(
                """select name from `tabExpense Document`
                   where name != %s and company = %s and supplier = %s and status != 'Duplicate'
                     and replace(upper(invoice_no), ' ', '') = %s""",
                (doc.name, doc.company, doc.supplier, ref))
            if other:
                duplicate = True
                warnings.append("Already uploaded as %s." % other[0][0])
        # Expenses were booked as Journal Entries with the invoice number in the
        # reference field, often without the supplier: a match there is a warning.
        if len(ref) >= 5:
            candidates = frappe.db.sql(
                """select je.name, replace(upper(je.cheque_no), ' ', '') ref,
                          (select group_concat(distinct a.party separator '\n') from `tabJournal Entry Account` a
                            where a.parent = je.name and a.party_type = 'Supplier') parties
                   from `tabJournal Entry` je
                   where je.company = %s and je.docstatus < 2
                     and replace(upper(je.cheque_no), ' ', '') like %s
                   limit 20""",
                (doc.company, "%" + ref.replace("%", "") + "%"), as_dict=True)
            # The whole number must match ("FT2026/14" is not "FT2026/148"), and a
            # Journal Entry booked to another supplier is that supplier's invoice.
            pattern = re.compile(r"(^|[^0-9A-Z])" + re.escape(ref) + r"($|[^0-9A-Z])")
            je = [c.name for c in candidates if pattern.search(c.ref or "") and c.name != doc.get("reference_name")
                  and not (doc.supplier and c.parties and doc.supplier not in c.parties.split("\n"))][:3]
            if je:
                warnings.append("Possible duplicate: Journal Entry %s has this invoice number in its reference."
                                % ", ".join(je))
    return duplicate, warnings


# --- 4. arithmetic and IVA validity ------------------------------------------

def check_amounts(doc, customer_nif, customer_name=None):
    warnings = []
    lines_net = sum(flt(l.net_amount) for l in doc.lines)
    if doc.net_total and abs(lines_net - doc.net_total) > tolerance(doc.net_total):
        warnings.append("The lines add up to %s but the net total reads %s." % (fmt(lines_net), fmt(doc.net_total)))
    if not doc.net_total:
        doc.net_total = lines_net

    known_line_iva = [flt(l.iva_amount) for l in doc.lines if l.iva_amount is not None]
    if known_line_iva and len(known_line_iva) == len(doc.lines) and doc.iva_total \
            and abs(sum(known_line_iva) - doc.iva_total) > tolerance(doc.iva_total):
        warnings.append("Line IVA adds up to %s but the IVA total reads %s." % (fmt(sum(known_line_iva)), fmt(doc.iva_total)))

    if doc.grand_total:
        expected = flt(doc.net_total) + flt(doc.iva_total)
        if abs(expected - doc.grand_total) > tolerance(doc.grand_total) and \
                abs(expected - flt(doc.withholding_on_invoice) - doc.grand_total) > tolerance(doc.grand_total):
            warnings.append("Net %s + IVA %s does not match the total %s."
                            % (fmt(doc.net_total), fmt(doc.iva_total), fmt(doc.grand_total)))
    else:
        warnings.append("The document total could not be read.")

    for l in doc.lines:
        if l.iva_rate is not None and flt(l.iva_rate) not in VALID_IVA_RATES:
            warnings.append("Line %s has an unusual IVA rate (%s%%)." % (l.idx, flt(l.iva_rate)))

    # Deductible IVA needs a proper tax invoice addressed to this company.
    reasons = []
    company_nif = norm_nif(frappe.get_cached_value("Company", doc.company, "tax_id"))
    if doc.doc_type not in TAX_INVOICE_TYPES:
        reasons.append("the document type is %s" % (doc.doc_type or "unknown"))
    if not doc.supplier_nif:
        reasons.append("the supplier NIF was not read")
    if not doc.invoice_no:
        reasons.append("the invoice number was not read")
    read_nif = norm_nif(customer_nif)
    if company_nif and read_nif != company_nif:
        if _is_company_misread(doc.company, company_nif, read_nif, customer_name):
            warnings.append("The customer NIF was read as %s; it was taken as %s's NIF %s because the customer "
                            "name is the company's and the digits are almost the same. Check it on the document."
                            % (read_nif, doc.company, company_nif))
        else:
            reasons.append("it is not addressed to this company's NIF %s (reads %s)"
                           % (company_nif, read_nif or "none"))
    doc.is_valid_tax_invoice = 0 if reasons else 1
    if reasons and flt(doc.iva_total):
        warnings.append("IVA of %s treated as NOT deductible because %s. Tick 'Valid tax invoice' if that is wrong."
                        % (fmt(doc.iva_total), "; ".join(reasons)))
    if not doc.invoice_no:
        warnings.append("The invoice number could not be read.")
    if not doc.invoice_date:
        warnings.append("The invoice date could not be read.")
    return warnings


def auto_draft_blockers(doc, data):
    """Reasons a draft must not be made without a person looking first."""
    out = []
    if not data.get("is_supplier_document"):
        out.append("it does not look like a supplier invoice")
    if data.get("multiple_documents"):
        out.append("the file holds more than one document")
    lines_net = sum(flt(l.net_amount) for l in doc.lines)
    if doc.net_total and abs(lines_net - doc.net_total) > tolerance(doc.net_total):
        out.append("the lines do not add up to the net total")
    if not doc.invoice_no:
        out.append("the invoice number could not be read, so duplicates cannot be checked")
    if not doc.grand_total:
        out.append("the total could not be read")
    else:
        expected = flt(doc.net_total) + flt(doc.iva_total)
        if abs(expected - doc.grand_total) > tolerance(doc.grand_total) and \
                abs(expected - flt(doc.withholding_on_invoice) - doc.grand_total) > tolerance(doc.grand_total):
            out.append("net + IVA does not match the total")
    return out


def _edit_distance(a, b):
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _is_company_misread(company, company_nif, read_nif, customer_name):
    """A till receipt's small print loses or swaps a digit of the company's NIF.
    Accept it only when the customer printed is the company itself and the NIF
    is at most two digits off."""
    if not read_nif or not customer_name:
        return False
    names = {norm_name(company), norm_name(frappe.get_cached_value("Company", company, "company_name"))}
    if norm_name(customer_name) not in names:
        return False
    return _edit_distance(read_nif, company_nif) <= 2


# --- 5. accounts from rules and history --------------------------------------

def load_rules(company):
    return frappe.get_all(
        "Expense Account Rule",
        filters={"enabled": 1, "company": company},
        fields=["name", "supplier", "keyword", "account", "subject_to_withholding", "priority"])


def match_rule(rules, supplier, description):
    text = norm_text(description)
    best = None
    for r in rules:
        if r.supplier and r.supplier != supplier:
            continue
        if r.keyword and norm_text(r.keyword) not in text:
            continue
        if not r.supplier and not r.keyword:
            continue
        key = (r.priority or 0, (1 if r.supplier else 0) + (1 if r.keyword else 0))
        if best is None or key > best[0]:
            best = (key, r)
    return best[1] if best else None


def supplier_history(company, supplier, months, before=None):
    """Expense accounts this supplier was booked to: (Counter, examples).

    ``before`` limits history to entries posted before that date, so an accuracy
    test never scores an entry against itself.
    """
    if not supplier:
        return Counter(), []
    anchor = getdate(before) if before else getdate(nowdate())
    cutoff = add_months(anchor, -int(months or 18))
    # Without a limit, 'before' is a month ahead: everything booked so far counts.
    before = anchor if before else add_months(anchor, 1)
    args = {"supplier": supplier, "company": company, "cutoff": cutoff, "before": before}
    counts = Counter()
    for row in frappe.db.sql(
        """select e.account, count(distinct e.parent) n
           from `tabJournal Entry Account` e
           join `tabJournal Entry Account` s on s.parent = e.parent
                and s.party_type = 'Supplier' and s.party = %(supplier)s
           join `tabJournal Entry` je on je.name = e.parent
           join tabAccount a on a.name = e.account and a.root_type = 'Expense'
           where je.docstatus = 1 and je.company = %(company)s and je.posting_date >= %(cutoff)s
             and je.posting_date < %(before)s
           group by e.account""",
        args, as_dict=True):
        counts[row.account] += row.n
    for row in frappe.db.sql(
        """select i.expense_account account, count(distinct i.parent) n
           from `tabPurchase Invoice Item` i
           join `tabPurchase Invoice` p on p.name = i.parent
           join tabAccount a on a.name = i.expense_account and a.root_type = 'Expense'
           where p.docstatus = 1 and p.company = %(company)s and p.supplier = %(supplier)s
             and p.posting_date >= %(cutoff)s and p.posting_date < %(before)s
           group by i.expense_account""",
        args, as_dict=True):
        counts[row.account] += row.n

    examples = frappe.db.sql(
        """select je.posting_date, je.user_remark description, e.account
           from `tabJournal Entry Account` e
           join `tabJournal Entry Account` s on s.parent = e.parent
                and s.party_type = 'Supplier' and s.party = %(supplier)s
           join `tabJournal Entry` je on je.name = e.parent
           join tabAccount a on a.name = e.account and a.root_type = 'Expense'
           where je.docstatus = 1 and je.company = %(company)s and je.posting_date < %(before)s
           order by je.posting_date desc limit 10""",
        args, as_dict=True)
    examples += frappe.db.sql(
        """select p.posting_date, i.description, i.expense_account account
           from `tabPurchase Invoice Item` i
           join `tabPurchase Invoice` p on p.name = i.parent
           join tabAccount a on a.name = i.expense_account and a.root_type = 'Expense'
           where p.docstatus = 1 and p.company = %(company)s and p.supplier = %(supplier)s
             and p.posting_date < %(before)s
           order by p.posting_date desc limit 10""",
        args, as_dict=True)
    examples.sort(key=lambda r: r.posting_date, reverse=True)
    return counts, examples[:10]


def choose_accounts(doc, settings, history):
    """Fill accounts from rules, then history. Return the lines left for the AI."""
    rules = load_rules(doc.company)
    counts, _examples = history
    total = sum(counts.values())
    usual = None
    if counts and total >= int(settings.history_min_entries or 3):
        account, n = counts.most_common(1)[0]
        if n * 100.0 / total >= float(settings.history_min_share or 80):
            usual = (account, n, total)

    withholding_accounts = {a.account for a in settings.accounts if a.subject_to_withholding}
    unresolved = []
    for line in doc.lines:
        rule = match_rule(rules, doc.supplier, line.description)
        if rule:
            line.account = line.suggested_account = rule.account
            line.account_source = "Rule"
            line.confidence = "high"
            line.reason = "Rule %s%s" % (
                ("for " + doc.supplier) if rule.supplier else "",
                (" with keyword '%s'" % rule.keyword) if rule.keyword else "")
            line.withholding = 1 if (rule.subject_to_withholding or rule.account in withholding_accounts) else 0
            frappe.db.sql("update `tabExpense Account Rule` set times_used = times_used + 1 where name = %s", rule.name)
        elif usual:
            line.account = line.suggested_account = usual[0]
            line.account_source = "History"
            line.confidence = "high"
            line.reason = "%s of the supplier's last %s expense entries went to this account." % (usual[1], usual[2])
            line.withholding = 1 if usual[0] in withholding_accounts else 0
        else:
            unresolved.append(line)
    return unresolved


def apply_withholding(doc, settings):
    warnings = []
    withholding_accounts = {a.account for a in settings.accounts if a.subject_to_withholding}
    for line in doc.lines:
        if line.account and line.account in withholding_accounts:
            line.withholding = 1
    flagged = [l for l in doc.lines if l.withholding]
    if flt(doc.withholding_on_invoice) and not flagged:
        for l in doc.lines:
            l.withholding = 1
        flagged = list(doc.lines)
        warnings.append("The invoice shows withholding, so it was applied to every line. Check the lines.")
    doc.withholding_total = flt(sum(flt(l.net_amount) for l in flagged) * flt(settings.withholding_rate) / 100.0, 2)
    if flt(doc.withholding_on_invoice) and abs(doc.withholding_total - flt(doc.withholding_on_invoice)) > tolerance(doc.withholding_on_invoice):
        warnings.append("Withholding works out at %s but the invoice shows %s."
                        % (fmt(doc.withholding_total), fmt(doc.withholding_on_invoice)))
    elif doc.withholding_total and not flt(doc.withholding_on_invoice):
        accounts = sorted({(l.account or "").split(" - ")[0] for l in flagged})
        warnings.append("Withholding of %s (%s%%) applied because account %s is subject to withholding; "
                        "the invoice does not show it. Untick the line's withholding if the supplier is exempt."
                        % (fmt(doc.withholding_total), flt(settings.withholding_rate), ", ".join(accounts)))
    return warnings


def final_status(doc, duplicate, warnings):
    if duplicate:
        return "Duplicate"
    if warnings or not doc.supplier or any(not l.account for l in doc.lines) \
            or any(l.confidence and l.confidence != "high" for l in doc.lines):
        return "Needs Review"
    return "Ready"
