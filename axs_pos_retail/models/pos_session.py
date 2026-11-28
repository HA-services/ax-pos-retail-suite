import logging

from odoo import _, models

_logger = logging.getLogger(__name__)


class PosSession(models.Model):
    _inherit = 'pos.session'

    def _axs_auto_close(self):
        """Close and post the session, taking the counted cash as expected. Returns True when closed."""
        self.ensure_one()
        if self.state == 'closed':
            return True
        if any(order.state == 'draft' for order in self.order_ids):
            self.message_post(body=_("Not closed automatically: some orders are not paid yet."))
            return False
        try:
            with self.env.cr.savepoint():
                if 'cash_register_balance_end_real' in self._fields and self.config_id.cash_control:
                    self.cash_register_balance_end_real = self.cash_register_balance_end
                result = self.close_session_from_ui()
                ok = result.get('successful', result.get('status', True)) if isinstance(result, dict) else True
                if not ok or self.state != 'closed':
                    raise ValueError(result.get('message') if isinstance(result, dict) else result)
        except Exception as error:  # noqa: BLE001 - one failing session must not stop the others
            _logger.warning("Automatic closing of %s failed: %s", self.name, error)
            self.message_post(body=_("Automatic closing failed: %s", error))
            return False
        self.message_post(body=_("Closed automatically."))
        return True
