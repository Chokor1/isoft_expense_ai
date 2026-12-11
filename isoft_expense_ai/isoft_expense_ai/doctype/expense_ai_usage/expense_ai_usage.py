from frappe.model.document import Document


class ExpenseAIUsage(Document):
    """One call to the AI service: tokens and cost. Written by ai/usage.py only."""
