/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { PosOrderline } from "@point_of_sale/app/models/pos_order_line";
import { weightVolume } from "@axs_pos_retail/retail_core";

patch(PosOrderline.prototype, {
    getDisplayData() {
        const data = super.getDisplayData(...arguments);
        const code = this.product_id?.default_code;
        if (this.config?.axs_show_code && code && !String(data.productName).startsWith(`[${code}]`)) {
            data.productName = `[${code}] ${data.productName}`;
        }
        return data;
    },
});

patch(PosOrder.prototype, {
    /** Values added to the receipt by POS Retail Suite. */
    axsRetailReceipt() {
        const config = this.config_id;
        const retail = config.axsRetailData;
        const data = {
            note: this.axs_note || "",
            signature: config.axs_signature && config.axs_signature_receipt && this.axs_signature
                ? `data:image/png;base64,${this.axs_signature}`
                : "",
            signedBy: this.axs_signed_by || "",
            weight: "",
            volume: "",
            labelNote: _t("Note"),
            labelSigned: _t("Signed by"),
            labelWeight: _t("Total weight"),
            labelVolume: _t("Total volume"),
        };
        if (retail && (config.axs_show_weight || config.axs_show_volume)) {
            const totals = this.axsWeightVolume();
            if (config.axs_show_weight && totals.weight) {
                data.weight = `${totals.weight} ${retail.weight_uom}`;
            }
            if (config.axs_show_volume && totals.volume) {
                data.volume = `${totals.volume} ${retail.volume_uom}`;
            }
        }
        return data;
    },
    axsWeightVolume() {
        const retail = this.config_id.axsRetailData;
        if (!retail) {
            return { weight: 0, volume: 0 };
        }
        return weightVolume(
            this.get_orderlines().map((line) => ({ productId: line.product_id?.id, qty: line.get_quantity() })),
            retail
        );
    },
    export_for_printing() {
        const data = super.export_for_printing(...arguments);
        data.axsRetail = this.axsRetailReceipt();
        // the rounding line is not an item sold
        const rounding = this.config_id.axs_rounding_product_id?.id;
        if (data.axs && rounding) {
            const qty = this.get_orderlines()
                .filter((line) => line.product_id?.id === rounding)
                .reduce((sum, line) => sum + line.get_quantity(), 0);
            if (qty) {
                data.axs.itemCount -= qty;
                data.axs.itemCountLabel = String(Math.round(data.axs.itemCount * 1000) / 1000);
            }
        }
        return data;
    },
});
