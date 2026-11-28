from odoo import _, api, fields, models
from odoo.exceptions import ValidationError


class ResPartner(models.Model):
    _inherit = 'res.partner'

    axs_pos_max_discount = fields.Float(
        string='Maximum POS Discount (%)',
        help="Highest total discount this customer can get in the point of sale, as a percentage of the order. "
             "0 means no limit.")

    @api.constrains('axs_pos_max_discount')
    def _check_axs_pos_max_discount(self):
        if any(not 0 <= partner.axs_pos_max_discount <= 100 for partner in self):
            raise ValidationError(_("The maximum discount must be between 0 and 100%."))
