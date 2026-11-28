/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { PosStore } from "@point_of_sale/app/store/pos_store";
import { ErrorPopup } from "@point_of_sale/app/errors/popups/error_popup";
import { ConfirmPopup } from "@point_of_sale/app/utils/confirm_popup/confirm_popup";
import { NumberPopup } from "@point_of_sale/app/utils/input_popups/number_popup";
import { SelectionPopup } from "@point_of_sale/app/utils/input_popups/selection_popup";
import { TextInputPopup } from "@point_of_sale/app/utils/input_popups/text_input_popup";
import {
    EMPTY_RETAIL_DATA,
    STORAGE_LIST,
    STORAGE_NIGHT,
    SHORTCUTS,
    applyBodyClass,
    dialogOpen,
    fixedToPercent,
    isTyping,
    limitProblems,
    readFlag,
    roundingDelta,
    shortcutOf,
    writeFlag,
} from "@axs_pos_retail/retail_core";
import { AxsSignaturePopup } from "@axs_pos_retail/app/axs_signature_dialog";
import { parseFloat as parseNumber } from "@web/views/fields/parsers";

patch(PosStore.prototype, {
    async after_load_server_data() {
        const res = await super.after_load_server_data(...arguments);
        this.axsRetail = { ...EMPTY_RETAIL_DATA };
        try {
            this.axsRetail = {
                ...EMPTY_RETAIL_DATA,
                ...(await this.orm.call("pos.config", "axs_retail_data", [[this.config.id]])),
            };
        } catch {
            // offline start: the retail data comes with the next reload
        }
        this.config.axsRetailData = this.axsRetail;
        applyBodyClass("axs-night", this.config.axs_night_mode && readFlag(STORAGE_NIGHT));
        applyBodyClass("axs-list-view", this.config.axs_list_view && readFlag(STORAGE_LIST));
        if (this.config.axs_shortcuts) {
            this.axsKeyHandler = (event) => this.axsOnKey(event);
            window.addEventListener("keydown", this.axsKeyHandler);
        }
        return res;
    },
    destroy() {
        if (this.axsKeyHandler) {
            window.removeEventListener("keydown", this.axsKeyHandler);
        }
        return super.destroy?.(...arguments);
    },

    // ------------------------------------------------------------------ helpers
    axsAlert(title, body) {
        this.env.services.popup.add(ErrorPopup, { title, body });
    },
    /** Open a popup and give back its payload, or ``undefined`` when it is cancelled. */
    async axsPopup(Popup, props) {
        const { confirmed, payload } = await this.env.services.popup.add(Popup, props);
        return confirmed ? payload : undefined;
    },
    async axsAsk(title, body) {
        const { confirmed } = await this.env.services.popup.add(ConfirmPopup, { title, body });
        return confirmed;
    },
    axsParse(value) {
        try {
            return parseNumber(String(value));
        } catch {
            return NaN;
        }
    },
    axsFormat(amount) {
        return this.env.utils.formatCurrency(amount);
    },
    axsProduct(id) {
        return this.db.get_product_by_id(id);
    },
    axsConfigId(field) {
        const value = this.config[field];
        return Array.isArray(value) ? value[0] : value?.id || value || false;
    },
    axsIsReductionLine(line) {
        const ids = [
            this.axsConfigId("axs_discount_product_id"),
            this.axsConfigId("axs_coupon_product_id"),
            this.axsConfigId("axs_rounding_product_id"),
        ];
        return Boolean(line.axs_coupon_code) || ids.includes(line.get_product().id);
    },
    axsIsRoundingLine(line) {
        return line.get_product().id === this.axsConfigId("axs_rounding_product_id");
    },
    /** Ask for the manager PIN. Resolves to true when it is right. */
    async axsAskManager(reason) {
        if (!this.axsRetail.has_pin) {
            this.axsAlert(_t("Manager approval needed"), _t("Ask a manager to set a PIN in the settings."));
            return false;
        }
        const pin = await this.axsPopup(NumberPopup, {
            title: _t("Manager PIN"),
            subtitle: reason,
            isPassword: true,
        });
        if (!pin) {
            return false;
        }
        const result = await this.orm.call("pos.config", "axs_check_manager_pin", [
            [this.config.id],
            String(pin),
            reason,
        ]);
        if (!result.ok) {
            this.axsAlert(_t("Not approved"), result.message);
            return false;
        }
        const order = this.get_order();
        if (order) {
            const stamp = new Date().toLocaleString();
            order.axs_approval_log = [order.axs_approval_log, `${stamp}: ${reason}`].filter(Boolean).join("\n");
        }
        return true;
    },

    // ------------------------------------------------------------------ default customer
    add_new_order() {
        const order = super.add_new_order(...arguments);
        const partnerId = this.axsConfigId("axs_default_partner_id");
        const partner = partnerId && this.db.get_partner_by_id(partnerId);
        if (order && partner && !order.get_partner()) {
            order.set_partner(partner);
        }
        return order;
    },

    // ------------------------------------------------------------------ cart actions
    async axsClearCart() {
        const order = this.get_order();
        if (!order || order.is_empty()) {
            return;
        }
        if (this.config.axs_clear_confirm) {
            const ok = await this.axsAsk(_t("Clear the cart?"), _t("All the lines of this order are removed."));
            if (!ok) {
                return;
            }
        }
        if (this.config.axs_approve_clear && !(await this.axsAskManager(_t("Clear the cart")))) {
            return;
        }
        for (const line of [...order.get_orderlines()]) {
            order.removeOrderline(line);
        }
    },
    async axsLineDiscount() {
        const order = this.get_order();
        const line = order?.get_selected_orderline();
        if (!line || this.axsIsReductionLine(line)) {
            this.axsAlert(_t("Select a line"), _t("Select the product line to discount."));
            return;
        }
        const lineTotal = line.get_unit_price() * line.get_quantity();
        const value = await this.axsPopup(NumberPopup, {
            title: _t("Line discount amount"),
            subtitle: _t("%(product)s, line total %(total)s", {
                product: line.get_full_product_name(),
                total: this.axsFormat(lineTotal),
            }),
            startingValue: "",
            isInputSelected: true,
        });
        if (value === undefined || value === null || value === "") {
            return;
        }
        const amount = this.axsParse(value);
        if (!(amount > 0) || amount > lineTotal + 1e-9) {
            this.axsAlert(_t("Wrong amount"), _t("Enter an amount between 0 and the line total."));
            return;
        }
        line.set_discount(fixedToPercent(amount, lineTotal));
    },
    async axsRound() {
        const order = this.get_order();
        const product = this.axsProduct(this.axsConfigId("axs_rounding_product_id"));
        if (!order || !product) {
            return;
        }
        for (const line of [...order.get_orderlines()].filter((l) => this.axsIsRoundingLine(l))) {
            order.removeOrderline(line);
        }
        const total = order.get_total_with_tax();
        const delta = roundingDelta(total, this.config.axs_rounding_step, this.config.axs_rounding_method);
        if (Math.abs(delta) < 0.000001) {
            this.env.services.notification.add(_t("The total is already rounded."), { type: "info" });
            return;
        }
        await order.add_product(product, { price: delta, quantity: 1, merge: false });
    },
    async axsChooseSet() {
        const sets = this.axsRetail.sets || [];
        if (!sets.length) {
            this.axsAlert(_t("No product set"), _t("Create product sets in Point of Sale > Configuration."));
            return;
        }
        const chosen = await this.axsPopup(SelectionPopup, {
            title: _t("Add a product set"),
            list: sets.map((s) => ({ id: s.id, label: s.name, item: s })),
        });
        if (chosen) {
            await this.axsAddSet(chosen);
        }
    },
    async axsAddSet(productSet) {
        const order = this.get_order();
        const missing = [];
        this.axsSkipSuggestions = true;
        try {
            for (const item of productSet.lines) {
                const product = this.axsProduct(item.product_id);
                if (!product) {
                    missing.push(item.product_id);
                    continue;
                }
                await order.add_product(product, { quantity: item.qty });
            }
        } finally {
            this.axsSkipSuggestions = false;
        }
        if (missing.length) {
            this.axsAlert(
                _t("Some products were not added"),
                _t("%s products of the set are not sold in this point of sale.", missing.length)
            );
        }
    },
    async axsOrderNote() {
        const order = this.get_order();
        if (!order) {
            return;
        }
        const notes = this.axsRetail.notes || [];
        let note = null;
        if (notes.length) {
            const chosen = await this.axsPopup(SelectionPopup, {
                title: _t("Order note"),
                list: [
                    ...notes.map((n) => ({ id: n.id, label: n.name, item: n.name })),
                    { id: 0, label: _t("Write a note..."), item: "__custom__" },
                    { id: -1, label: _t("Remove the note"), item: "__remove__" },
                ],
            });
            if (!chosen) {
                return;
            }
            note = chosen;
        }
        if (note === "__remove__") {
            order.axs_note = "";
            return;
        }
        if (note === null || note === "__custom__") {
            note = await this.axsPopup(TextInputPopup, {
                title: _t("Order note"),
                startingValue: order.axs_note || "",
                placeholder: _t("Printed on the receipt"),
            });
            if (note === undefined || note === null) {
                return;
            }
        }
        order.axs_note = String(note).trim();
    },
    async axsSign() {
        const order = this.get_order();
        const result = await this.axsPopup(AxsSignaturePopup, {
            title: _t("Customer signature"),
            name: order.axs_signed_by || order.get_partner()?.name || "",
        });
        if (result) {
            order.axs_signature = result.signature;
            order.axs_signed_by = result.name;
        }
    },
    async axsCreatePurchase() {
        const order = this.get_order();
        const partner = order?.get_partner();
        if (!partner) {
            this.axsAlert(_t("Vendor needed"), _t("Select the vendor as the customer of the order first."));
            return;
        }
        const lines = order
            .get_orderlines()
            .filter((line) => !this.axsIsReductionLine(line) && line.get_quantity() > 0)
            .map((line) => ({ product_id: line.get_product().id, qty: line.get_quantity() }));
        if (!lines.length) {
            this.axsAlert(_t("Empty order"), _t("Add the products to order from the vendor."));
            return;
        }
        const ok = await this.axsAsk(
            this.config.axs_purchase_confirm ? _t("Create a purchase order") : _t("Create a request for quotation"),
            _t("The products of the cart are ordered from %s. The cart is then cleared.", partner.name)
        );
        if (!ok) {
            return;
        }
        const result = await this.orm.call("pos.config", "axs_create_purchase_order", [
            [this.config.id],
            { partner_id: partner.id, lines },
        ]);
        this.removeOrder(order, false);
        this.add_new_order();
        this.env.services.notification.add(_t("Purchase document %s created.", result.name), { type: "success" });
    },
    async axsAdvancePayment() {
        const partner = this.get_order()?.get_partner();
        if (!partner) {
            this.axsAlert(_t("Customer needed"), _t("Select the customer who pays first."));
            return;
        }
        const journals = this.axsRetail.journals || [];
        if (!journals.length) {
            return;
        }
        let journal = journals[0];
        if (journals.length > 1) {
            journal = await this.axsPopup(SelectionPopup, {
                title: _t("Payment received in"),
                list: journals.map((j) => ({ id: j.id, label: j.name, item: j })),
            });
            if (!journal) {
                return;
            }
        }
        const amount = await this.axsPopup(NumberPopup, {
            title: _t("Advance payment of %s", partner.name),
            subtitle: journal.name,
            startingValue: "",
            isInputSelected: true,
        });
        if (!amount) {
            return;
        }
        const memo = await this.axsPopup(TextInputPopup, {
            title: _t("Memo"),
            placeholder: _t("For example: deposit for order 123"),
        });
        if (memo === undefined || memo === null) {
            return;
        }
        const result = await this.orm.call("pos.config", "axs_register_advance", [
            [this.config.id],
            {
                partner_id: partner.id,
                journal_id: journal.id,
                amount: this.axsParse(amount),
                memo,
            },
        ]);
        this.env.services.notification.add(
            _t("Payment %(name)s of %(amount)s recorded.", {
                name: result.name,
                amount: this.axsFormat(result.amount),
            }),
            { type: "success" }
        );
    },
    axsToggleNight() {
        const on = !document.body.classList.contains("axs-night");
        applyBodyClass("axs-night", on);
        writeFlag(STORAGE_NIGHT, on);
    },
    axsToggleList() {
        const on = !document.body.classList.contains("axs-list-view");
        applyBodyClass("axs-list-view", on);
        writeFlag(STORAGE_LIST, on);
    },
    axsShowShortcuts() {
        this.axsAlert(
            _t("Keyboard shortcuts"),
            SHORTCUTS.map((s) => `${s.key}: ${_t(s.label)}`).join("\n")
        );
    },
    async axsOnKey(event) {
        if (isTyping(event) || dialogOpen() || this.mainScreen?.component?.name !== "ProductScreen") {
            return;
        }
        const shortcut = SHORTCUTS.find((s) => s.key === shortcutOf(event));
        if (!shortcut) {
            return;
        }
        event.preventDefault();
        const actions = {
            customer: () => this.selectPartner(),
            search: () => document.querySelector(".pos-search-bar input, .search-bar-container input, .search-box input")?.focus(),
            lineDiscount: () => this.config.axs_line_discount && this.axsLineDiscount(),
            note: () => this.config.axs_note_presets && this.axsOrderNote(),
            sets: () => this.config.axs_product_sets && this.axsChooseSet(),
            round: () => this.config.axs_rounding && this.axsRound(),
            pay: () => this.get_order() && !this.get_order().is_empty() && this.get_order().pay(),
            newOrder: () => this.add_new_order(),
            clear: () => this.config.axs_clear_cart && this.axsClearCart(),
            help: () => this.axsShowShortcuts(),
        };
        await actions[shortcut.action]?.();
    },

    // ------------------------------------------------------------------ barcodes and suggestions
    axsProductOfBarcode(code) {
        if (!this.config.axs_extra_barcodes) {
            return null;
        }
        const id = this.axsRetail.barcodes[code];
        return id ? this.axsProduct(id) : null;
    },
    /** Offer the suggested products of ``product`` after it was added to ``order``. */
    async axsSuggest(order, product) {
        const suggested = (this.axsRetail.suggestions[product.id] || [])
            .map((id) => this.axsProduct(id))
            .filter(Boolean);
        if (!suggested.length) {
            return;
        }
        const chosen = await this.axsPopup(SelectionPopup, {
            title: _t("Customers also take"),
            list: suggested.map((p) => ({
                id: p.id,
                label: `${p.display_name}  ${this.axsFormat(p.get_price(order.pricelist, 1))}`,
                item: p,
            })),
        });
        if (chosen) {
            this.axsSkipSuggestions = true;
            try {
                await order.add_product(chosen, {});
            } finally {
                this.axsSkipSuggestions = false;
            }
        }
    },

    // ------------------------------------------------------------------ checks before payment
    axsLimitProblems(order) {
        const partner = order.get_partner();
        const partnerLimit = this.config.axs_customer_max_discount
            ? this.axsRetail.partner_limits[partner?.id] || 0
            : 0;
        const minPrices = this.config.axs_min_price ? this.axsRetail.min_prices : {};
        const lines = [...order.get_orderlines()]
            .filter((line) => !this.axsIsRoundingLine(line))
            .map((line) => ({
                productId: line.get_product().id,
                name: line.get_full_product_name(),
                unitPrice: line.get_unit_price(),
                listPrice: line.get_product().get_price(order.pricelist, line.get_quantity()),
                qty: line.get_quantity(),
                discount: line.get_discount(),
                isReduction: this.axsIsReductionLine(line),
            }));
        return limitProblems({ lines, minPrices, partnerLimit, format: (v) => this.axsFormat(v) });
    },
    async axsCheckBeforePayment(order) {
        const { prices, discount } = this.axsLimitProblems(order);
        const messages = [];
        if (prices.length) {
            messages.push(_t("Below the minimum price:") + "\n" + prices.join("\n"));
        }
        if (discount) {
            messages.push(_t("Discount above the limit of the customer: %s", discount));
        }
        if (messages.length) {
            if (this.config.axs_approve_limits) {
                const ok = await this.axsAskManager(messages.join("\n"));
                if (!ok) {
                    return false;
                }
            } else {
                this.axsAlert(_t("Limits exceeded"), messages.join("\n\n"));
                return false;
            }
        }
        if (this.config.axs_block_expired) {
            const lots = [];
            for (const line of order.get_orderlines()) {
                for (const lot of line.pack_lot_lines || []) {
                    if (lot.lot_name) {
                        lots.push([line.get_product().id, lot.lot_name]);
                    }
                }
            }
            if (lots.length) {
                const expired = await this.orm.call("pos.config", "axs_check_lots", [[this.config.id], lots]);
                if (expired.length) {
                    this.axsAlert(_t("Expired lots"), expired.join("\n"));
                    return false;
                }
            }
        }
        return true;
    },
    axsWeightVolumeLabel(order) {
        const totals = order.axsWeightVolume();
        const parts = [];
        if (this.config.axs_show_weight && totals.weight) {
            parts.push(`${_t("Weight")} ${totals.weight} ${this.axsRetail.weight_uom}`);
        }
        if (this.config.axs_show_volume && totals.volume) {
            parts.push(`${_t("Volume")} ${totals.volume} ${this.axsRetail.volume_uom}`);
        }
        return parts.join("  ·  ");
    },
});
