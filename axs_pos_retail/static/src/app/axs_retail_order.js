/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { weightVolume } from "@axs_pos_retail/retail_core";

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
            this.getOrderlines().map((line) => ({ productId: line.product_id?.id, qty: line.getQuantity() })),
            retail
        );
    },
    /** The rounding line is not an item sold. */
    axsReceiptData() {
        const data = super.axsReceiptData(...arguments);
        const rounding = this.config_id.axs_rounding_product_id?.id;
        if (rounding) {
            const qty = this.getOrderlines()
                .filter((line) => line.product_id?.id === rounding)
                .reduce((sum, line) => sum + line.getQuantity(), 0);
            if (qty) {
                data.itemCount -= qty;
                data.itemCountLabel = String(Math.round(data.itemCount * 1000) / 1000);
            }
        }
        return data;
    },
});
