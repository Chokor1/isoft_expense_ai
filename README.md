## Isoft Expense AI

Reads supplier expense invoices (PDF or photo) with OpenAI or Claude and books them as a
**draft** Journal Entry (or Purchase Invoice) with the supplier, invoice number, expense
account per line, deductible IVA and supplier withholding, with the PDF attached.
Drafts are created automatically after reading; automatic submit is an option, off by default.

### Flow

1. **Expense Document → Upload invoices** (list view), or a new Expense Document with the file attached.
2. A background job (queue `long`) reads the file: `ai/extract.py` (call 1, the PDF goes to the provider, JSON comes back).
   `ai/llm.py` speaks to OpenAI (Responses API, strict JSON schema, `store: false`) or Claude.
3. `ai/resolve.py`, no AI: supplier by NIF, duplicates (same file, same supplier + invoice number in a
   Purchase Invoice, invoice number in a Journal Entry reference), arithmetic, account from
   **Expense Account Rules**, then from the **supplier's history**. IVA printed on the document is
   deducted (whether or not the invoice number or a NIF could be read); accounts marked
   **IVA never deductible** keep it in the cost. An invoice addressed to another company's NIF
   is flagged for a check.
4. `ai/classify.py` (call 2, text only) runs only for lines still without an account. It can only answer
   with an account listed in Expense AI Settings.
5. With **Create the draft automatically** on (default), the draft is made as soon as every line has an
   account; if it cannot be made (no supplier found, say) the reason is added to the warnings and the
   accountant finishes it from the Expense Document (PDF on the left, fields on the right) with **Create draft**.
   No draft is made automatically when the file is not a supplier invoice (proforma, quote), the
   totals do not add up, or the invoice number is not clear (not read, or cut off like "FT /4"):
   the page then asks the accountant to **type the invoice number**; the duplicate check runs again
   with it and the draft is made. **Several documents in one file**: copies of the same invoice
   (Original, Duplicado, 2ª via) are read once; each different invoice gets its own Expense Document
   on the same file ("Split from"), read and drafted on its own. Split documents are not each other's
   duplicates; the same file uploaded again still is. A document in a foreign currency waits
   for the accountant to **confirm the exchange rate** on the page (offered: the last rate confirmed
   for that currency, else the latest Currency Exchange, else 0); the entry is then built in company
   currency at that rate, with the rate in the remark. Changing a confirmed rate drops an untouched draft.
   No draft is made automatically either when the photo is not clear, the same supplier and total
   already appear under another invoice number within 45 days (possible re-issue), or the total is
   more than 10× the supplier's largest earlier one (possible misread).
   With **Submit automatically** on, documents with status Ready (no warning, supplier found by NIF,
   all accounts high confidence) up to the set total are submitted straight away.
   "Remember for this supplier" on a line saves a rule. For a supplier whose lines go to several
   accounts, the rule is limited to the line's first meaningful word.

   Reading rules added after the December 2026 re-test:
   * If the lines, the net, the IVA and the total do not add up, the file is **read a second time**
     with the problem named; the reading with fewer problems is kept ("Read twice" in the warnings).
   * A **discount on the document total** (lines add up to more than the net) is spread over the lines.
   * A supplier not found by NIF is matched by a **close name** (one clear match), with a warning to check it.
   * Accounts marked **IVA never deductible** in Expense AI Settings (e.g. 7281 Copa) keep the IVA
     in the cost even on a valid tax invoice.
   * **Book each invoice to one account** (setting): every line goes to the account of the largest line,
     the way ITEC books most invoices.
6. On submit, `ai/learn.py` records how many lines kept the suggested account (`lines_kept / lines_total`).

### Expense AI page (/app/expense-ai-center)

The accountant's inbox, in the Invenza layout (sidebar, light/dark from the desk theme).

* **Upload** (one button, top right): opens a menu with two choices, a sheet from the bottom on a phone.
  * **Upload file**: PDFs and images (JPG, PNG, WEBP, HEIC), several at once. Files can also be dropped
    anywhere on the page or pasted. Files are private; reading starts straight away and the queue updates live.
  * **Take photo**: a phone or tablet opens its own camera app; a computer opens the webcam inside the page
    (greyed out when the computer has no camera).
  * Every image, picked or photographed, is checked in the browser before upload: too small (< 700 px),
    too dark, empty, or blurred (Laplacian sharpness < 80 on a 1000 px copy; sharp scans measure 700+,
    a 2 px blur about 20) is refused. A photo must be taken again; refused files are listed in one
    message with "Choose another file" or "Take photo". There is no "use anyway". Accepted images are
    sent as a JPEG of at most 2400 px. If the AI still cannot read the total or two key fields, the
    document says "Take it again" and a retaken photo replaces it.
  * The empty inbox shows the same two choices as large tiles.
* **Phone**: below 760 px the sidebar becomes a menu (☰), the list fills the screen, and a document
  opens full screen (summary first, Approve bar at the bottom, "Open the PDF" since phones do not
  show PDFs inline).
* **Exchange rate**: a foreign-currency document shows "confirm the exchange rate" instead of the
  entry; the box is filled with the suggested rate and can be edited. Once confirmed the entry is
  shown with "1 USD = … AKZ · Change".
* **Queue**: Inbox, Ready to approve, Needs attention, Booked by hand, Approved, Reported results.
* **Document**: opens only when a row is clicked (switching section closes it; Esc or ×
  too). The file sits beside a read-only summary: checks, supplier, NIF, invoice reference,
  invoice and posting dates, and the entry's accounts with debit / credit. Nothing is edited
  on the page; changes are made in the Journal Entry form.
* **Approve & submit**: creates and submits the Journal Entry in one step. The row is locked and the
  version checked, so a double click or a second person cannot book it twice.
* **Open journal entry**: the AI's draft (created if needed, after the duplicate check)
  opens in the Journal Entry form to edit and submit; submitting it there closes the
  document (`learn.on_submit`). If the draft cannot be built (missing supplier or
  account) an empty linked entry opens instead. Coming back to the tab refreshes the page.
* **… menu**: Mark as read correctly, Report a bad result, Add a note, Book by hand,
  Read again, Open full form, Delete.
* **Book by hand (empty entry)**, in the … menu: a linked draft with no accounts, for
  documents the AI cannot prepare; submitting it closes the document.
* **Delete**: pending documents only (with their draft and file); the uploader or an Accounts Manager.
* **Duplicates** (`ai/guard.py`): an invoice already in a submitted entry (same file, or same
  supplier + invoice number) cannot be approved, and its draft cannot be submitted from the
  Journal Entry form either (before_submit hook). Lookalikes ask for confirmation.
* **Report a bad result**: reasons + note per document; Insights shows accuracy, what went
  wrong, suppliers corrected most (add a rule from there), weekly outcomes and reading cost.
* **Account rules**: list, switch off, delete, or add a supplier (+ word) → account rule.

The app tile (Expense AI, green sparkles) is in the ISOFT app catalogue with
"promote when missing" off: it only shows where the app is installed.

### Setup

1. OpenAI: paste the key in **Expense AI Settings → OpenAI API key** (model `gpt-5.6-luna` by default).
   Claude: `bench --site <site> set-config anthropic_api_key <key>`, `bench restart`, Provider = Anthropic.
2. **Expense AI Settings**: company, IVA account (345231), withholding account (3433) and rate,
   **Load expense accounts**, then remove the ones the AI must never use and write "Use for" notes.
   **Test connection**.
3. Give users the **Expense AI User** role (plus normal Journal Entry / Purchase Invoice rights).

### Accuracy test (creates nothing)

    cd sites
    ../env/bin/python ../apps/isoft_expense_ai/isoft_expense_ai/tools/evaluate.py --site <site> --limit 30

It runs past expense Journal Entries' attached PDFs through the pipeline (rules off, history only
from before each entry) and compares with what was booked. Each document costs one or two API calls.
