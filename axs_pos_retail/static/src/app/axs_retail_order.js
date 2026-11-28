/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosOrder } from "@point_of_sale/app/models/pos_order";
import { weightVolume } from "@axs_pos_retail/retail_core";
import { GeneratePrinterData } from "@point_of_sale/app/utils/printer/generate_printer_data";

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
    _isItemCountExcludedLine(line) {
        return (
            super._isItemCountExcludedLine(...arguments) ||
            line.product_id?.id === this.config_id.axs_rounding_product_id?.id
        );
    },
});

// Odoo 20 prints receipts from a server template filled with this data (mirrored in Python)
patch(GeneratePrinterData.prototype, {
    generateReceiptData() {
        const data = super.generateReceiptData(...arguments);
        const retail = this.order.axsRetailReceipt();
        data.extra_data = data.extra_data || {};
        data.extra_data.axs_retail = {
            note: retail.note || false,
            signature: retail.signature || false,
            signed_by: retail.signedBy || false,
            weight: retail.weight || false,
            volume: retail.volume || false,
        };
        return data;
    },
    generateLineData() {
        const lines = super.generateLineData(...arguments);
        if (this.order.config_id.axs_show_code) {
            for (const line of lines) {
                const product = line.product_data || {};
                const code = product.default_code;
                if (code && !String(product.display_name || "").startsWith(`[${code}]`)) {
                    product.display_name = `[${code}] ${product.display_name}`;
                }
            }
        }
        return lines;
    },
});
