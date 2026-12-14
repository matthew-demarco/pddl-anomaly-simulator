"""Helper scripts package (upgrade_problems, make_plans).

This file makes `tools` a regular package, so `from tools.upgrade_problems import ...`
in server.py and pddl_model.py always resolves to THIS folder, even if another
package named `tools` is installed on the machine.
"""
