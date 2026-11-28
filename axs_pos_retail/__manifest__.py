{
    'name': 'POS Retail Suite | Manager PIN, Signature, Product Sets, Rounding, Reports, Import and More',
    'version': '20.0.1.0.0',
    'category': 'Sales/Point of Sale',
    'summary': 'Retail tools for the point of sale: manager approval PIN, customer discount limits, minimum prices, '
               'product sets, suggestions, extra barcodes, rounding, order notes, signatures, purchase orders, '
               'advance payments, WhatsApp receipts, night mode, shortcuts, retail reports, order import and '
               'automatic session closing.',
    'description': """
POS Retail Suite by AXSync
==========================
Builds on POS Suite Pro (reorder, returns, coupons, discounts, bags, stock and quotations) and adds the tools
retail stores ask for: manager PIN approvals, customer discount limits, minimum sale prices, fixed line
discounts, clear cart, order rounding, product sets, product suggestions, extra barcodes, internal references,
total weight and volume, product list view, night mode, keyboard shortcuts, order notes, customer signatures,
purchase orders and advance payments from the point of sale, WhatsApp receipts, expired lot blocking,
ten retail reports in PDF and Excel, a back-end receipt, order import from CSV or Excel and automatic
closing of sessions.
""",
    'author': 'AXSync',
    'website': 'https://axsync.com',
    'support': 'hunain@axsync.com',
    'license': 'OPL-1',
    'price': 90.0,
    'currency': 'USD',
    'depends': ['axs_pos_suite', 'purchase', 'account'],
    'data': [
                'security/security.xml',
        'security/ir.access.csv',
        'data/retail_data.xml',
        'views/pos_config_views.xml',
        'views/product_views.xml',
        'views/pos_lists_views.xml',
        'views/pos_order_views.xml',
        'views/wizard_views.xml',
        'report/retail_reports.xml',
        'receipt/pos_order_receipt.xml',
    ],
    'assets': {
        'point_of_sale._assets_pos': [
            'axs_pos_retail/static/src/**/*',
        ],
    },
    'images': ['static/description/banner.png'],
    'installable': True,
    'application': False,
}
