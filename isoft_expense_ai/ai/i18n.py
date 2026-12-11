"""Show the messages saved on an Expense Document in the reader's language.

Warnings, holds and errors are stored in English, once, when the document is read: several
people with different languages look at the same document. They are translated when shown:
each line is matched against the templates below (the app's messages that carry values), the
template is looked up in the translations and the values in it are put back, themselves
translated when they are one of these messages. A line that matches nothing stays as stored.
Keep this list in step with the messages in ai/*.py and center.py.
"""
import re

import frappe

CONTEXT = "Expense AI"

TEMPLATES = (
    "A draft already exists ({0}). Delete or cancel it first.",
    "A draft already exists: {0}",
    "Account {0} does not belong to {1}.",
    "Account {0} is listed twice.",
    "Choose an account for line(s) {0}.",
    "Confirm the {0} exchange rate first.",
    "Cost center {0} does not belong to {1}.",
    "Enter the exchange rate: how many {0} for 1 {1}.",
    "Expense Document {0} no longer exists.",
    "Invoice {0} of this supplier was also uploaded as {1} ({2}).",
    "Invoice {0} of {1} is already booked in {2} ({3}).",
    "Journal Entry {0} ({1}) has invoice number {2} in its reference.",
    "Line {0}: account {1} belongs to {2}.",
    "Mode of Payment {0} has no account for {1}.",
    "Only the person who uploaded {0} or an Accounts Manager can delete it.",
    "Purchase Invoice {0} has this supplier and invoice number.",
    "Row {0}: {1} is a group; choose ledger accounts.",
    "The draft {0} was edited or submitted: change the rate in the journal entry itself.",
    "The draft {0} was edited or submitted: change the reference in the journal entry itself.",
    "The draft {0} was edited or submitted; it would no longer match a new reading.",
    "The invoice is in {0}. Confirm the exchange rate first.",
    "The invoice is in {0}: confirm the exchange rate to see the entry.",
    "The same file was also uploaded as {0} ({1}).",
    "This file is already booked in {0} {1} ({2}).",
    "{0} is already approved as {1}.",
    "{0} is already booked; only the notes can change.",
    "{0} is already submitted.",
    "{0} is booked in {1}. Cancel that entry first; booked documents are kept.",
    "{0} {1} was submitted from this document; cancel it first.",
    "{0} {1} converted at {2} {3} per {4} (rate confirmed by the accountant)",
    "Retenção na fonte {0}%",
    "No allowed expense accounts are set in Expense AI Settings for {0}, so {1} line(s) were left without an account.",
    "No account was suggested for line {0}.",
    "The file holds {0} different invoices: this document is {1}; {2} {3} for the others.",
    "Split from {0}: the file holds several invoices; this document is the invoice {1}.",
    "Read twice: it did not add up either time ({0}).",
    "total {0}",
    "dated {0}",
    "The file holds {0} copies of the same invoice{1}; it was read once.",
    "Read twice: the first reading did not add up ({0}); the second did{1}.",
    "Expense AI: reading {0} failed",
    "Unexpected error while reading the document (Error Log {0}).",
    "{0} cannot create a {1}. Give them the Accounts User role, or let an accountant use Create draft.",
    "Draft not created automatically: {0}",
    "Draft not submitted automatically: {0}",
    "No draft was created automatically because {0}. Check the document, then use Create draft.",
    "A discount of {0} ({1}%) on the document total was spread over the lines.",
    "No supplier with NIF {0}. Choose the supplier or create it first.",
    "Whole invoice booked to {0}, the account of most of it (setting: one account per invoice).",
    "Could not read: {0}.",
    "Note from the reading: {0}",
    "the lines add up to {0}, not to the net total {1}",
    "net {0} + IVA {1} is not the total {2}",
    "Supplier found by a close name: the document reads \"{0}\"{1}. Check that it is {2}.",
    "Same supplier and total: {0} also has {1} within {2} days. Check that this is not the same invoice issued again under a new number.",
    "The total {0} is more than {1} times the largest amount this supplier billed before ({2}). Check that the amount was read correctly.",
    "The lines add up to {0} but the net total reads {1}.",
    "Line IVA adds up to {0} but the IVA total reads {1}.",
    "the {0} exchange rate has to be confirmed first",
    "Rule {0}{1}",
    "Withholding works out at {0} but the invoice shows {1}.",
    "Currency {0} is not set up; check the currency.",
    "Supplier found by name: the NIF was read as {0} but {1} has NIF {2}. Check the NIF on the document.",
    "The same file was already uploaded as {0}.",
    "Net {0} + IVA {1} does not match the total {2}.",
    "Line {0} has an unusual IVA rate ({1}%).",
    "The customer NIF was read as {0}; it was taken as {1}'s NIF {2} because the customer name is the company's and the digits are almost the same. Check it on the document.",
    "The invoice is addressed to NIF {0}, not {1}'s NIF {2}. Check that it is the company's.",
    "{0} of the supplier's last {1} expense entries went to this account.",
    "Withholding of {0} ({1}%) applied because account {2} is subject to withholding; the invoice does not show it. Untick the line's withholding if the supplier is exempt.",
    "The invoice date could not be read ({0}).",
    "{0} suppliers share NIF {1}; {2} was chosen.",
    "Supplier found by name only (NIF {0} is not on the supplier).",
    "Already booked: Purchase Invoice {0} has this supplier and invoice number.",
    "Already uploaded as {0}.",
    "Possible duplicate: Journal Entry {0} has this invoice number in its reference.",
    " with keyword '{0}'",
    "Only PDF and image files (JPG, PNG, WEBP) can be read. This file is {0}.",
    "The attached file {0} was not found.",
    "The file is {0} MB; the limit is {1} MB.",
    "OpenAI could not answer: {0}",
    "Could not reach the AI service: {0}",
    "The AI service returned an error: {0}",
    "OpenAI refused access: {0}",
    "OpenAI does not know the model {0}. Change it in Expense AI Settings.",
    "OpenAI is busy or the account is out of credit: {0}",
    "Could not reach OpenAI: {0}",
    "OpenAI returned an error: {0}",
    "The AI service rejected the request: {0}",
    "Unsupported content block {0}.",
    "OpenAI rejected the request: {0}",
    "Invoice number typed by {0}.",
    "{0} was changed since you opened it (by someone else, or the AI finished reading). It has been reloaded: check it and try again.",
    "The draft {0} was edited in its own form, so it is kept as it is. Finish it there, or delete that draft first.",
    "Supplier {0} has no payable account for {1}. Set it on the supplier (Accounting) or set 'Paid with'.",
    "for {0}",
    " with NIF {0}",
)

#: Two values side by side cannot be split by a plain pattern.
SPECIAL = {
    "Rule {0}{1}": r"^Rule (for .+?)?( with keyword '.*')?$",
    "The file holds {0} different invoices: this document is {1}; {2} {3} for the others.":
        r"^The file holds (\d+) different invoices: this document is (.*?); (.*) (was created|were created) for the others\.$",
}

_compiled = None


def _patterns():
    """(regex, template, order of the values) for each template, most specific first."""
    global _compiled
    if _compiled is None:
        out = []
        for t in TEMPLATES:
            order = [int(i) for i in re.findall(r"\{(\d)\}", t)]
            if t in SPECIAL:
                rx = SPECIAL[t]
            else:
                rx, seen = "^", set()
                for piece, idx in zip(re.split(r"\{\d\}", t), order + [None]):
                    rx += re.escape(piece)
                    if idx is None:
                        continue
                    rx += "(?P=v%d)" % idx if idx in seen else "(?P<v%d>.*?)" % idx
                    seen.add(idx)
                rx += "$"
            fixed = len(re.sub(r"\{\d\}", "", t))
            out.append((re.compile(rx, re.S), t, sorted(set(order)) if t not in SPECIAL else order, fixed))
        out.sort(key=lambda x: -x[3])
        _compiled = [x[:3] for x in out]
    return _compiled


def _lookup(full, key):
    return full.get("%s:%s" % (key, CONTEXT)) or full.get(key)


def _tr(text, full, depth=0):
    if not text or depth > 4:
        return text
    for rx, key, order in _patterns():
        m = rx.match(text)
        if not m:
            continue
        target = _lookup(full, key)
        if not target:
            return text
        named = m.groupdict()
        values = {i: named["v%d" % i] for i in order} if named else dict(zip(order, m.groups()))
        args = [_arg(values.get(i) or "", full, depth + 1) for i in range(max(order) + 1)]
        try:
            out = target.format(*args)
        except (IndexError, KeyError, ValueError):
            return text
        # Translations are stored trimmed: keep the spaces of pieces such as " better".
        lead, trail = text[:len(text) - len(text.lstrip())], text[len(text.rstrip()):]
        return lead + out.strip() + trail if out.strip() else out
    # A plain sentence or piece (for example an error raised with _(), or " better").
    target = _lookup(full, text) or _lookup(full, text.strip())
    if not target:
        return text
    lead, trail = text[:len(text) - len(text.lstrip())], text[len(text.rstrip()):]
    return lead + target + trail


def _arg(value, full, depth):
    # Reasons are joined with "; " (for example the causes of a hold),
    if "; " in value:
        return "; ".join(_arg(p, full, depth) for p in value.split("; "))
    out = _tr(value, full, depth)
    if out != value:
        return out
    # and labels with ", " (for example "FT 12, total 1 000,00, dated 2026-01-05").
    if ", " in value:
        return ", ".join(_tr(p, full, depth) for p in value.split(", "))
    return value


def _full_dict():
    lang = getattr(frappe.local, "lang", None) or "en"
    if lang.startswith("en"):
        return None
    from frappe.translate import get_full_dict
    return get_full_dict(lang) or None


def translate(text):
    """One stored message, or several on separate lines, in the user's language."""
    full = _full_dict()
    if not full or not text:
        return text
    return "\n".join(_tr(line, full) for line in text.split("\n"))


def translate_list(items):
    full = _full_dict()
    if not full:
        return list(items)
    return [_tr(w, full) for w in items]
