import base64
import io
from collections import defaultdict
from datetime import datetime, time, timedelta

from odoo import _, api, fields, models
from odoo.exceptions import UserError

REPORTS = [
    ('z', 'Z Report (session summary)'),
    ('product_day', 'Product Sales by Day'),
    ('salesperson', 'Sales by Salesperson'),
    ('top_products', 'Top Products'),
    ('top_customers', 'Top Customers'),
    ('payments', 'Payments by Method'),
    ('profit', 'Product Profitability'),
    ('category', 'Sales by Product Category'),
    ('invoices', 'Invoice Summary'),
    ('cash', 'Cash In and Out'),
]
DONE_STATES = ('paid', 'done', 'invoiced')


class AxsPosReportWizard(models.TransientModel):
    _name = 'axs.pos.report.wizard'
    _description = 'Point of Sale Reports'

    report_type = fields.Selection(REPORTS, string='Report', required=True, default='z')
    date_from = fields.Date(string='From', required=True, default=fields.Date.context_today)
    date_to = fields.Date(string='To', required=True, default=fields.Date.context_today)
    config_ids = fields.Many2many('pos.config', string='Points of Sale', help="Leave empty for all.")
    session_ids = fields.Many2many(
        'pos.session', string='Sessions',
        help="Z report: the sessions to print. Leave empty for the sessions opened in the period.")
    limit = fields.Integer(string='Rows in Top Reports', default=10)
    xlsx_file = fields.Binary(readonly=True, attachment=False)
    xlsx_name = fields.Char(readonly=True)

    @api.constrains('date_from', 'date_to', 'limit')
    def _check_dates(self):
        for wizard in self:
            if wizard.date_from > wizard.date_to:
                raise UserError(_("The start date must be before the end date."))
            if wizard.limit < 1:
                raise UserError(_("Show at least one row."))

    # ------------------------------------------------------------------ helpers
    def _period(self):
        """Start and end of the period as naive UTC datetimes, using the user's time zone."""
        tz_name = self.env.context.get('tz') or self.env.user.tz or 'UTC'
        try:
            import pytz
            tz = pytz.timezone(tz_name)
        except Exception:  # noqa: BLE001
            import pytz
            tz = pytz.utc
        start = tz.localize(datetime.combine(self.date_from, time.min)).astimezone(pytz.utc).replace(tzinfo=None)
        end = tz.localize(datetime.combine(self.date_to + timedelta(days=1), time.min)).astimezone(
            pytz.utc).replace(tzinfo=None)
        return start, end

    def _local_date(self, value):
        return fields.Datetime.context_timestamp(self, value).date() if value else False

    def _order_domain(self):
        start, end = self._period()
        domain = [('state', 'in', DONE_STATES), ('date_order', '>=', start), ('date_order', '<', end)]
        if self.config_ids:
            domain.append(('config_id', 'in', self.config_ids.ids))
        return domain

    def _orders(self):
        return self.env['pos.order'].search(self._order_domain())

    def _technical_products(self):
        """Discount, coupon, rounding and tip lines: they are not products sold."""
        configs = self.env['pos.config'].search([])
        products = (configs.mapped('axs_discount_product_id') | configs.mapped('axs_coupon_product_id')
                    | configs.mapped('axs_rounding_product_id'))
        if 'tip_product_id' in configs._fields:
            products |= configs.mapped('tip_product_id')
        return products

    def _line_rows(self, orders):
        """Order lines of ``orders`` read in one query, without discount, coupon, rounding and tip lines."""
        if not orders:
            return []
        return self.env['pos.order.line'].search_read(
            [('order_id', 'in', orders.ids), ('product_id', 'not in', self._technical_products().ids)],
            ['order_id', 'product_id', 'qty', 'price_unit', 'discount', 'price_subtotal', 'price_subtotal_incl',
             'total_cost'])

    def _money(self):
        return self.env.company.currency_id

    def _section(self, title, columns, rows, totals=None):
        return {'title': title, 'columns': columns, 'rows': rows, 'totals': totals}

    @staticmethod
    def _col(label, kind='text'):
        return {'label': label, 'kind': kind}

    # ------------------------------------------------------------------ report data
    def _report_data(self):
        self.ensure_one()
        builder = getattr(self, '_data_%s' % self.report_type)
        title = dict(self._fields['report_type']._description_selection(self.env))[self.report_type]
        configs = ', '.join(self.config_ids.mapped('name')) or _('All points of sale')
        return {
            'title': title,
            'subtitle': _('%(start)s to %(end)s, %(configs)s', start=fields.Date.to_string(self.date_from),
                          end=fields.Date.to_string(self.date_to), configs=configs),
            'company': self.env.company.name,
            'currency': self._money().symbol,
            'sections': builder(),
        }

    def _data_product_day(self):
        orders = self._orders()
        date_of = {o.id: self._local_date(o.date_order) for o in orders}
        totals = defaultdict(lambda: [0.0, 0.0])
        names = {}
        for line in self._line_rows(orders):
            key = (date_of[line['order_id'][0]], line['product_id'][0])
            names[line['product_id'][0]] = line['product_id'][1]
            totals[key][0] += line['qty']
            totals[key][1] += line['price_subtotal_incl']
        rows = [[fields.Date.to_string(day), names[pid], qty, amount]
                for (day, pid), (qty, amount) in sorted(totals.items(), key=lambda i: (i[0][0], names[i[0][1]]))]
        return [self._section(_('Products sold per day'),
                              [self._col(_('Date')), self._col(_('Product')), self._col(_('Quantity'), 'qty'),
                               self._col(_('Sales (taxes incl.)'), 'money')],
                              rows, ['', _('Total'), sum(r[2] for r in rows), sum(r[3] for r in rows)])]

    def _data_salesperson(self):
        totals = defaultdict(lambda: [0, 0.0, 0.0])
        for order in self._orders():
            key = order.user_id.name or _('Unknown')
            totals[key][0] += 1
            totals[key][1] += order.amount_total - order.amount_tax
            totals[key][2] += order.amount_total
        rows = [[name, count, untaxed, total, total / count if count else 0.0]
                for name, (count, untaxed, total) in sorted(totals.items(), key=lambda i: -i[1][2])]
        return [self._section(_('Sales by salesperson'),
                              [self._col(_('Salesperson')), self._col(_('Orders'), 'int'),
                               self._col(_('Untaxed'), 'money'), self._col(_('Total'), 'money'),
                               self._col(_('Average Order'), 'money')],
                              rows, [_('Total'), sum(r[1] for r in rows), sum(r[2] for r in rows),
                                     sum(r[3] for r in rows), ''])]

    def _product_totals(self, orders):
        totals = defaultdict(lambda: {'qty': 0.0, 'untaxed': 0.0, 'total': 0.0, 'cost': 0.0})
        names = {}
        for line in self._line_rows(orders):
            pid = line['product_id'][0]
            names[pid] = line['product_id'][1]
            item = totals[pid]
            item['qty'] += line['qty']
            item['untaxed'] += line['price_subtotal']
            item['total'] += line['price_subtotal_incl']
            item['cost'] += line['total_cost'] or 0.0
        return totals, names

    def _data_top_products(self):
        totals, names = self._product_totals(self._orders())
        ranked = sorted(totals.items(), key=lambda i: -i[1]['total'])[:self.limit]
        rows = [[rank, names[pid], v['qty'], v['total']] for rank, (pid, v) in enumerate(ranked, start=1)]
        by_qty = sorted(totals.items(), key=lambda i: -i[1]['qty'])[:self.limit]
        rows_qty = [[rank, names[pid], v['qty'], v['total']] for rank, (pid, v) in enumerate(by_qty, start=1)]
        columns = [self._col('#', 'int'), self._col(_('Product')), self._col(_('Quantity'), 'qty'),
                   self._col(_('Sales (taxes incl.)'), 'money')]
        return [self._section(_('Best sellers by amount'), columns, rows),
                self._section(_('Best sellers by quantity'), columns, rows_qty)]

    def _data_top_customers(self):
        totals = defaultdict(lambda: [0, 0.0])
        names = {}
        for order in self._orders().filtered('partner_id'):
            partner = order.partner_id.commercial_partner_id
            names[partner.id] = partner.display_name
            totals[partner.id][0] += 1
            totals[partner.id][1] += order.amount_total
        ranked = sorted(totals.items(), key=lambda i: -i[1][1])[:self.limit]
        rows = [[rank, names[pid], count, amount] for rank, (pid, (count, amount)) in enumerate(ranked, start=1)]
        return [self._section(_('Top customers'),
                              [self._col('#', 'int'), self._col(_('Customer')), self._col(_('Orders'), 'int'),
                               self._col(_('Total'), 'money')], rows)]

    def _data_payments(self):
        orders = self._orders()
        totals = defaultdict(lambda: [0, 0.0])
        if orders:
            for payment in self.env['pos.payment'].search_read([('pos_order_id', 'in', orders.ids)],
                                                               ['payment_method_id', 'amount']):
                name = payment['payment_method_id'][1] if payment['payment_method_id'] else _('Unknown')
                totals[name][0] += 1
                totals[name][1] += payment['amount']
        rows = [[name, count, amount] for name, (count, amount) in sorted(totals.items())]
        return [self._section(_('Payments by method'),
                              [self._col(_('Payment Method')), self._col(_('Payments'), 'int'),
                               self._col(_('Amount'), 'money')],
                              rows, [_('Total'), sum(r[1] for r in rows), sum(r[2] for r in rows)])]

    def _data_profit(self):
        totals, names = self._product_totals(self._orders())
        rows = []
        for pid, v in sorted(totals.items(), key=lambda i: -(i[1]['untaxed'] - i[1]['cost'])):
            margin = v['untaxed'] - v['cost']
            rows.append([names[pid], v['qty'], v['untaxed'], v['cost'], margin,
                         (margin / v['untaxed'] * 100.0) if v['untaxed'] else 0.0])
        untaxed = sum(r[2] for r in rows)
        margin = sum(r[4] for r in rows)
        return [self._section(_('Margin per product'),
                              [self._col(_('Product')), self._col(_('Quantity'), 'qty'),
                               self._col(_('Sales (untaxed)'), 'money'), self._col(_('Cost'), 'money'),
                               self._col(_('Margin'), 'money'), self._col(_('Margin %'), 'percent')],
                              rows, [_('Total'), sum(r[1] for r in rows), untaxed, sum(r[3] for r in rows), margin,
                                     (margin / untaxed * 100.0) if untaxed else 0.0])]

    def _data_category(self):
        totals, names = self._product_totals(self._orders())
        products = self.env['product.product'].with_context(active_test=False).browse(list(totals))
        by_categ = defaultdict(lambda: [0.0, 0.0, 0.0])
        for product in products:
            v = totals[product.id]
            key = product.categ_id.complete_name or _('No category')
            by_categ[key][0] += v['qty']
            by_categ[key][1] += v['untaxed']
            by_categ[key][2] += v['total']
        grand = sum(v[2] for v in by_categ.values())
        rows = [[name, qty, untaxed, total, (total / grand * 100.0) if grand else 0.0]
                for name, (qty, untaxed, total) in sorted(by_categ.items(), key=lambda i: -i[1][2])]
        return [self._section(_('Sales by product category'),
                              [self._col(_('Category')), self._col(_('Quantity'), 'qty'),
                               self._col(_('Untaxed'), 'money'), self._col(_('Total'), 'money'),
                               self._col(_('Share'), 'percent')],
                              rows, [_('Total'), sum(r[1] for r in rows), sum(r[2] for r in rows), grand, 100.0
                                     if grand else 0.0])]

    def _data_invoices(self):
        orders = self._orders().filtered('account_move')
        rows = []
        for order in orders.sorted('date_order'):
            move = order.account_move
            rows.append([fields.Date.to_string(move.invoice_date or self._local_date(order.date_order)), move.name,
                         order.name, order.partner_id.display_name or '', move.amount_untaxed, move.amount_total,
                         dict(move._fields['payment_state']._description_selection(self.env)).get(
                             move.payment_state, '')])
        return [self._section(_('Invoiced orders'),
                              [self._col(_('Date')), self._col(_('Invoice')), self._col(_('Order')),
                               self._col(_('Customer')), self._col(_('Untaxed'), 'money'),
                               self._col(_('Total'), 'money'), self._col(_('Payment'))],
                              rows, ['', '', '', _('Total'), sum(r[4] for r in rows), sum(r[5] for r in rows), ''])]

    def _sessions(self):
        if self.session_ids:
            return self.session_ids
        start, end = self._period()
        domain = [('start_at', '>=', start), ('start_at', '<', end)]
        if self.config_ids:
            domain.append(('config_id', 'in', self.config_ids.ids))
        return self.env['pos.session'].search(domain, order='start_at')

    def _cash_rows(self, sessions):
        rows = []
        if not sessions:
            return rows
        for line in self.env['account.bank.statement.line'].search([('pos_session_id', 'in', sessions.ids)],
                                                                   order='id'):
            rows.append([line.pos_session_id.name, fields.Date.to_string(line.date),
                         line.payment_ref or '', _('In') if line.amount >= 0 else _('Out'), line.amount])
        return rows

    def _data_cash(self):
        rows = self._cash_rows(self._sessions())
        return [self._section(_('Cash moves'),
                              [self._col(_('Session')), self._col(_('Date')), self._col(_('Reason')),
                               self._col(_('Type')), self._col(_('Amount'), 'money')],
                              rows, ['', '', '', _('Total'), sum(r[4] for r in rows)])]

    def _data_z(self):
        sessions = self._sessions()
        if not sessions:
            return [self._section(_('No session in this period'), [self._col('')], [])]
        sections = []
        for session in sessions:
            orders = session.order_ids.filtered(lambda o: o.state in DONE_STATES)
            sales = orders.filtered(lambda o: o.amount_total >= 0)
            refunds = orders - sales
            lines = self._line_rows(orders)
            discount = sum(l['qty'] * l['price_unit'] * (l['discount'] or 0.0) / 100.0 for l in lines)
            configs = self.env['pos.config'].search([])
            reduction_products = configs.mapped('axs_discount_product_id') | configs.mapped('axs_coupon_product_id')
            reductions = -sum(orders.lines.filtered(lambda l: l.product_id in reduction_products).mapped(
                'price_subtotal_incl'))
            opened = fields.Datetime.context_timestamp(self, session.start_at) if session.start_at else False
            closed = fields.Datetime.context_timestamp(self, session.stop_at) if session.stop_at else False
            summary = [
                [_('Point of sale'), session.config_id.name, 'text'],
                [_('Opened by'), session.user_id.name, 'text'],
                [_('Opened'), opened.strftime('%Y-%m-%d %H:%M') if opened else '', 'text'],
                [_('Closed'), closed.strftime('%Y-%m-%d %H:%M') if closed else _('Still open'), 'text'],
                [_('Orders'), len(sales), 'int'],
                [_('Refunds'), len(refunds), 'int'],
                [_('Sales (taxes incl.)'), sum(sales.mapped('amount_total')), 'money'],
                [_('Refunded'), sum(refunds.mapped('amount_total')), 'money'],
                [_('Taxes'), sum(orders.mapped('amount_tax')), 'money'],
                [_('Net total'), sum(orders.mapped('amount_total')), 'money'],
                [_('Line discounts given'), discount, 'money'],
                [_('Order discounts and coupons'), reductions, 'money'],
            ]
            sections.append({'title': _('Session %s', session.name), 'kv': True,
                             'columns': [self._col(_('Item')), self._col(_('Value'))],
                             'rows': summary, 'totals': None})
            payments = defaultdict(float)
            for payment in orders.payment_ids:
                payments[payment.payment_method_id.name] += payment.amount
            sections.append(self._section(_('Payments'),
                                          [self._col(_('Payment Method')), self._col(_('Amount'), 'money')],
                                          [[k, v] for k, v in sorted(payments.items())],
                                          [_('Total'), sum(payments.values())]))
            taxes = defaultdict(lambda: [0.0, 0.0])
            for line in orders.lines:
                key = ', '.join(line.tax_ids_after_fiscal_position.mapped('name')) or _('No tax')
                taxes[key][0] += line.price_subtotal
                taxes[key][1] += line.price_subtotal_incl - line.price_subtotal
            if taxes:
                sections.append(self._section(_('Taxes'),
                                              [self._col(_('Taxes')), self._col(_('Base'), 'money'),
                                               self._col(_('Tax Amount'), 'money')],
                                              [[k, v[0], v[1]] for k, v in sorted(taxes.items())]))
            totals, names = self._product_totals(orders)
            products = self.env['product.product'].with_context(active_test=False).browse(list(totals))
            by_categ = defaultdict(lambda: [0.0, 0.0])
            for product in products:
                key = product.categ_id.complete_name or _('No category')
                by_categ[key][0] += totals[product.id]['qty']
                by_categ[key][1] += totals[product.id]['total']
            sections.append(self._section(_('Sales by category'),
                                          [self._col(_('Category')), self._col(_('Quantity'), 'qty'),
                                           self._col(_('Total'), 'money')],
                                          [[k, v[0], v[1]] for k, v in sorted(by_categ.items())]))
            cash = self._cash_rows(session)
            if cash:
                sections.append(self._section(_('Cash moves'),
                                              [self._col(_('Session')), self._col(_('Date')),
                                               self._col(_('Reason')), self._col(_('Type')),
                                               self._col(_('Amount'), 'money')], cash))
        return sections

    # ------------------------------------------------------------------ outputs
    def action_print_pdf(self):
        self.ensure_one()
        return self.env.ref('axs_pos_retail.action_report_pos_analysis').report_action(self)

    def action_export_xlsx(self):
        self.ensure_one()
        import xlsxwriter
        data = self._report_data()
        buffer = io.BytesIO()
        book = xlsxwriter.Workbook(buffer, {'in_memory': True})
        sheet = book.add_worksheet(data['title'][:31])
        bold = book.add_format({'bold': True})
        title = book.add_format({'bold': True, 'font_size': 14})
        head = book.add_format({'bold': True, 'bg_color': '#E8EAF2', 'border': 1})
        formats = {
            'money': book.add_format({'num_format': '#,##0.00'}),
            'qty': book.add_format({'num_format': '#,##0.###'}),
            'percent': book.add_format({'num_format': '0.00"%"'}),
            'int': book.add_format({'num_format': '0'}),
            'text': None,
        }
        total_formats = {k: book.add_format({'bold': True, 'top': 1, **({'num_format': f.num_format} if f else {})})
                         for k, f in formats.items()}
        sheet.write(0, 0, data['title'], title)
        sheet.write(1, 0, data['subtitle'])
        row = 3
        width = 1
        for section in data['sections']:
            sheet.write(row, 0, section['title'], bold)
            row += 1
            kinds = [c['kind'] for c in section['columns']]
            if not section.get('kv'):
                for col, column in enumerate(section['columns']):
                    sheet.write(row, col, column['label'], head)
                row += 1
            for values in section['rows']:
                row_kinds = ['text', values[2]] if section.get('kv') else kinds
                values = values[:2] if section.get('kv') else values
                for col, value in enumerate(values):
                    fmt = formats.get(row_kinds[col] if col < len(row_kinds) else 'text')
                    sheet.write(row, col, value, fmt) if fmt else sheet.write(row, col, value)
                width = max(width, len(values))
                row += 1
            if section.get('totals'):
                for col, value in enumerate(section['totals']):
                    sheet.write(row, col, value, total_formats.get(kinds[col] if col < len(kinds) else 'text'))
                row += 1
            row += 1
        sheet.set_column(0, width, 18)
        book.close()
        self.write({'xlsx_file': base64.b64encode(buffer.getvalue()).decode(),
                    'xlsx_name': '%s.xlsx' % data['title'].replace('/', '-')})
        return {
            'type': 'ir.actions.act_url',
            'url': '/web/content/%s/%s/xlsx_file/%s?download=true' % (self._name, self.id, self.xlsx_name),
            'target': 'self',
        }


class ReportPosAnalysis(models.AbstractModel):
    _name = 'report.axs_pos_retail.report_pos_analysis'
    _description = 'Point of Sale Report'

    @api.model
    def _get_report_values(self, docids, data=None):
        wizards = self.env['axs.pos.report.wizard'].browse(docids)
        return {
            'doc_ids': docids,
            'doc_model': 'axs.pos.report.wizard',
            'docs': wizards,
            'reports': [wizard._report_data() for wizard in wizards],
            'fmt': self._format,
        }

    def _format(self, value, kind):
        if value is None or value is False or (isinstance(value, str) and value == ''):
            return ''
        if kind == 'money':
            return '{:,.2f}'.format(value)
        if kind == 'qty':
            return ('{:,.3f}'.format(value)).rstrip('0').rstrip('.')
        if kind == 'percent':
            return '{:.2f}%'.format(value)
        if kind == 'int':
            return '{:,}'.format(int(value)) if isinstance(value, (int, float)) else value
        return value
