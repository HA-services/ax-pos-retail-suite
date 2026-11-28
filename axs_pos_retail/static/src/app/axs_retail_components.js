/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { ControlButtons } from "@point_of_sale/app/screens/product_screen/control_buttons/control_buttons";
import { ProductScreen } from "@point_of_sale/app/screens/product_screen/product_screen";
import { ProductCard } from "@point_of_sale/app/components/product_card/product_card";
import { Orderline } from "@point_of_sale/app/components/orderline/orderline";
import { PaymentScreen } from "@point_of_sale/app/screens/payment_screen/payment_screen";
import { ReceiptScreen } from "@point_of_sale/app/screens/receipt_screen/receipt_screen";
import { TicketScreen } from "@point_of_sale/app/screens/ticket_screen/ticket_screen";
import { TextInputPopup } from "@point_of_sale/app/components/popups/text_input_popup/text_input_popup";
import { makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { fillMessage, whatsappUrl } from "@axs_pos_retail/retail_core";

patch(ControlButtons.prototype, {
    get axsNightOn() {
        return document.body.classList.contains("axs-night");
    },
});

patch(ProductScreen.prototype, {
    async _barcodeProductAction(code) {
        const product = this.pos.axsProductOfBarcode(code.base_code || code.code);
        if (product) {
            await this.pos.addLineToCurrentOrder(
                { product_id: product, product_tmpl_id: product.product_tmpl_id },
                {},
                false
            );
            this.numberBuffer.reset();
            return;
        }
        return super._barcodeProductAction(...arguments);
    },
});

ProductCard.props = { ...ProductCard.props, axsCode: { type: String, optional: true } };

patch(Orderline.prototype, {
    get lineScreenValues() {
        const values = super.lineScreenValues;
        const line = this.line;
        const code = line?.product_id?.default_code;
        if (values.name && code && line.config?.axs_show_code && !String(values.name).startsWith(`[${code}]`)) {
            values.name = `[${code}] ${values.name}`;
        }
        return values;
    },
});

patch(PaymentScreen.prototype, {
    async validateOrder(isForceValidate) {
        const order = this.currentOrder;
        const config = this.pos.config;
        if (config.axs_signature && config.axs_signature_required && order.isToInvoice() && !order.axs_signature) {
            this.pos.axsAlert(_t("Signature needed"), _t("Invoiced orders need the signature of the customer."));
            return;
        }
        return super.validateOrder(...arguments);
    },
});

patch(ReceiptScreen.prototype, {
    async axsSendWhatsapp() {
        const order = this.currentOrder;
        const partner = order.getPartner();
        let phone = partner?.mobile || partner?.phone || "";
        if (!phone) {
            phone = await makeAwaitable(this.dialog, TextInputPopup, {
                title: _t("WhatsApp number"),
                placeholder: _t("International format, for example +971501234567"),
            });
            if (!phone) {
                return;
            }
        }
        const text = fillMessage(this.pos.config.axs_whatsapp_message, {
            customer: partner?.name || _t("customer"),
            company: this.pos.company.name,
            order: order.pos_reference || order.name,
            total: this.env.utils.formatCurrency(order.priceIncl),
        });
        window.open(whatsappUrl(phone, text), "_blank", "noopener");
    },
});

patch(TicketScreen.prototype, {
    async onDoRefund() {
        if (this.pos.config.axs_approve_refund && !(await this.pos.axsAskManager(_t("Refund")))) {
            return;
        }
        return super.onDoRefund(...arguments);
    },
});
