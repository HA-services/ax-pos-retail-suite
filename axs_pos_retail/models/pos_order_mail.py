from odoo import models


class PosOrder(models.Model):
    """Odoo 16 and 17: messages and the history of changes on point of sale orders."""
    _name = 'pos.order'
    _inherit = ['pos.order', 'mail.thread']
