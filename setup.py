from setuptools import setup, find_packages

with open("requirements.txt") as f:
	install_requires = f.read().strip().split("\n")

# get version from __version__ variable in isoft_expense_ai/__init__.py
from isoft_expense_ai import __version__ as version

setup(
	name="isoft_expense_ai",
	version=version,
	description="Reads supplier expense invoices (PDF) with AI and drafts the Purchase Invoice or Journal Entry with the right account",
	author="ISOFT",
	author_email="ai.accounts@itec.co.ao",
	packages=find_packages(),
	zip_safe=False,
	include_package_data=True,
	install_requires=install_requires
)
