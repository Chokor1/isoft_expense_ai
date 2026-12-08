from . import __version__ as app_version  # noqa: F401

app_name = "isoft_expense_ai"
app_title = "Isoft Expense AI"
app_publisher = "ISOFT"
app_description = "Reads supplier expense invoices (PDF) with AI and drafts the Purchase Invoice or Journal Entry with the right account"
app_icon = "octicon octicon-file-pdf"
app_color = "#2563eb"
app_email = "ai.accounts@itec.co.ao"
app_license = "MIT"

before_install = "isoft_expense_ai.install.before_install"
after_install = "isoft_expense_ai.install.after_install"
after_migrate = "isoft_expense_ai.install.after_migrate"

# Record what was submitted from each Expense Document; free it on cancel/delete.
doc_events = {
    "Purchase Invoice": {
        "before_submit": "isoft_expense_ai.ai.guard.before_submit",
        "on_submit": "isoft_expense_ai.ai.learn.on_submit",
        "on_cancel": "isoft_expense_ai.ai.learn.on_cancel",
        "on_trash": "isoft_expense_ai.ai.learn.on_trash",
    },
    "Journal Entry": {
        "before_submit": "isoft_expense_ai.ai.guard.before_submit",
        "on_submit": "isoft_expense_ai.ai.learn.on_submit",
        "on_cancel": "isoft_expense_ai.ai.learn.on_cancel",
        "on_trash": "isoft_expense_ai.ai.learn.on_trash",
    },
}

# Cancelling a draft's Purchase Invoice must not ask to cancel the Expense Document too.
ignore_links_on_delete = ["Expense Document"]
