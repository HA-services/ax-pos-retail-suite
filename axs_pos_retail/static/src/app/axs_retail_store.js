/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { PosStore } from "@point_of_sale/app/services/pos_store";
import { NumberPopup } from "@point_of_sale/app/components/popups/number_popup/number_popup";
import { SelectionPopup } from "@point_of_sale/app/components/popups/selection_popup/selection_popup";
import { TextInputPopup } from "@point_of_sale/app/components/popups/text_input_popup/text_input_popup";
import { makeAwaitable, ask } from "@point_of_sale/app/utils/make_awaitable_dialog";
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
import { AxsSignatureDialog } from "@axs_pos_retail/app/axs_signature_dialog";

patch(PosStore.prototype, {
    async afterProcessServerData() {
        const res = await super.afterProcessServerData(...arguments);
        this.axsRetail = { ...EMPTY_RETAIL_DATA };
        try {
            this.axsRetail = {
                ...EMPTY_RETAIL_DATA,
                ...(await this.data.call("pos.config", "axs_retail_data", [[this.config.id]])),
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
        this.dialog.add(AlertDialog, { title, body });
    },
    axsFormat(amount) {
        return this.formatCurrency(amount);
    },
    axsProduct(id) {
        return this.models["product.product"].get(id);
    },
    axsIsReductionLine(line) {
        const ids = [
            this.config.axs_discount_product_id?.id,
            this.config.axs_coupon_product_id?.id,
            this.config.axs_rounding_product_id?.id,
        ];
        return Boolean(line.axs_coupon_code) || ids.includes(line.product_id?.id);
    },
    axsIsRoundingLine(line) {
        return line.product_id?.id === this.config.axs_rounding_product_id?.id;
    },
    /** Ask for the manager PIN. Resolves to true when it is right. */
    async axsAskManager(reason) {
        if (!this.axsRetail.has_pin) {
            this.axsAlert(_t("Manager approval needed"), _t("Ask a manager to set a PIN in the settings."));
            return false;
        }
        const pin = await makeAwaitable(this.dialog, NumberPopup, {
            title: _t("Manager PIN"),
            subtitle: reason,
            formatDisplayedValue: (value) => "•".repeat(String(value || "").length),
            placeholder: "••••",
        });
        if (!pin) {
            return false;
        }
        const result = await this.data.call("pos.config", "axs_check_manager_pin", [
            [this.config.id],
            String(pin),
            reason,
        ]);
        if (!result.ok) {
            this.axsAlert(_t("Not approved"), result.message);
            return false;
        }
        const order = this.getOrder();
        if (order) {
            const stamp = new Date().toLocaleString();
            order.axs_approval_log = [order.axs_approval_log, `${stamp}: ${reason}`].filter(Boolean).join("\n");
        }
        return true;
    },

    // ------------------------------------------------------------------ default customer
    addNewOrder() {
        const order = super.addNewOrder(...arguments);
        const partner = this.config.axs_default_partner_id;
        if (order && partner && !order.getPartner()) {
            order.setPartner(partner);
        }
        return order;
    },

    // ------------------------------------------------------------------ cart actions
    async axsClearCart() {
        const order = this.getOrder();
        if (!order || order.isEmpty()) {
            return;
        }
        if (this.config.axs_clear_confirm) {
            const ok = await ask(this.dialog, {
                title: _t("Clear the cart?"),
                body: _t("All the lines of this order are removed."),
            });
            if (!ok) {
                return;
            }
        }
        if (this.config.axs_approve_clear && !(await this.axsAskManager(_t("Clear the cart")))) {
            return;
        }
        for (const line of [...order.getOrderlines()]) {
            order.removeOrderline(line);
        }
    },
    async axsLineDiscount() {
        const order = this.getOrder();
        const line = order?.getSelectedOrderline();
        if (!line || this.axsIsReductionLine(line)) {
            this.axsAlert(_t("Select a line"), _t("Select the product line to discount."));
            return;
        }
        const lineTotal = line.price_unit * line.getQuantity();
        const value = await makeAwaitable(this.dialog, NumberPopup, {
            title: _t("Line discount amount"),
            subtitle: _t("%(product)s, line total %(total)s", {
                product: line.getFullProductName(),
                total: this.axsFormat(lineTotal),
            }),
            startingValue: "",
        });
        if (value === undefined || value === null || value === "") {
            return;
        }
        const amount = this.parseValidFloat(String(value));
        if (!(amount > 0) || amount > lineTotal + 1e-9) {
            this.axsAlert(_t("Wrong amount"), _t("Enter an amount between 0 and the line total."));
            return;
        }
        line.setDiscount(fixedToPercent(amount, lineTotal));
    },
    async axsRound() {
        const order = this.getOrder();
        const product = this.config.axs_rounding_product_id;
        if (!order || !product) {
            return;
        }
        for (const line of order.getOrderlines().filter((l) => this.axsIsRoundingLine(l))) {
            order.removeOrderline(line);
        }
        const total = order.priceIncl;
        const delta = roundingDelta(total, this.config.axs_rounding_step, this.config.axs_rounding_method);
        if (Math.abs(delta) < 0.000001) {
            this.notification.add(_t("The total is already rounded."), { type: "info" });
            return;
        }
        await this.addLineToOrder(
            { product_id: product, product_tmpl_id: product.product_tmpl_id, qty: 1, price_unit: delta, tax_ids: [] },
            order,
            { merge: false },
            false
        );
    },
    async axsChooseSet() {
        const sets = this.axsRetail.sets || [];
        if (!sets.length) {
            this.axsAlert(_t("No product set"), _t("Create product sets in Point of Sale > Configuration."));
            return;
        }
        const chosen = await makeAwaitable(this.dialog, SelectionPopup, {
            title: _t("Add a product set"),
            list: sets.map((s) => ({ id: s.id, label: s.name, item: s })),
        });
        if (chosen) {
            await this.axsAddSet(chosen);
        }
    },
    async axsAddSet(productSet) {
        const order = this.getOrder();
        const missing = [];
        this.axsSkipSuggestions = true;
        try {
            for (const item of productSet.lines) {
                const product = this.axsProduct(item.product_id);
                if (!product) {
                    missing.push(item.product_id);
                    continue;
                }
                await this.addLineToOrder(
                    { product_id: product, product_tmpl_id: product.product_tmpl_id, qty: item.qty },
                    order,
                    {},
                    false
                );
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
        const order = this.getOrder();
        if (!order) {
            return;
        }
        const notes = this.axsRetail.notes || [];
        let note = null;
        if (notes.length) {
            const chosen = await makeAwaitable(this.dialog, SelectionPopup, {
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
            note = await makeAwaitable(this.dialog, TextInputPopup, {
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
        const order = this.getOrder();
        const result = await makeAwaitable(this.dialog, AxsSignatureDialog, {
            title: _t("Customer signature"),
            name: order.axs_signed_by || order.getPartner()?.name || "",
        });
        if (result) {
            order.axs_signature = result.signature;
            order.axs_signed_by = result.name;
        }
    },
    async axsCreatePurchase() {
        const order = this.getOrder();
        const partner = order?.getPartner();
        if (!partner) {
            this.axsAlert(_t("Vendor needed"), _t("Select the vendor as the customer of the order first."));
            return;
        }
        const lines = order
            .getOrderlines()
            .filter((line) => !this.axsIsReductionLine(line) && line.getQuantity() > 0)
            .map((line) => ({ product_id: line.product_id.id, qty: line.getQuantity() }));
        if (!lines.length) {
            this.axsAlert(_t("Empty order"), _t("Add the products to order from the vendor."));
            return;
        }
        const ok = await ask(this.dialog, {
            title: this.config.axs_purchase_confirm ? _t("Create a purchase order") : _t("Create a request for quotation"),
            body: _t("The products of the cart are ordered from %s. The cart is then cleared.", partner.name),
        });
        if (!ok) {
            return;
        }
        const result = await this.data.call("pos.config", "axs_create_purchase_order", [
            [this.config.id],
            { partner_id: partner.id, lines },
        ]);
        this.removeOrder(order, false);
        this.addNewOrder();
        this.notification.add(_t("Purchase document %s created.", result.name), { type: "success" });
    },
    async axsAdvancePayment() {
        const partner = this.getOrder()?.getPartner();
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
            journal = await makeAwaitable(this.dialog, SelectionPopup, {
                title: _t("Payment received in"),
                list: journals.map((j) => ({ id: j.id, label: j.name, item: j })),
            });
            if (!journal) {
                return;
            }
        }
        const amount = await makeAwaitable(this.dialog, NumberPopup, {
            title: _t("Advance payment of %s", partner.name),
            subtitle: journal.name,
            startingValue: "",
        });
        if (!amount) {
            return;
        }
        const memo = await makeAwaitable(this.dialog, TextInputPopup, {
            title: _t("Memo"),
            placeholder: _t("For example: deposit for order 123"),
        });
        if (memo === undefined || memo === null) {
            return;
        }
        const result = await this.data.call("pos.config", "axs_register_advance", [
            [this.config.id],
            {
                partner_id: partner.id,
                journal_id: journal.id,
                amount: this.parseValidFloat(String(amount)),
                memo,
            },
        ]);
        this.notification.add(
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
        if (isTyping(event) || dialogOpen() || this.router?.currentScreen?.() !== "ProductScreen") {
            return;
        }
        const shortcut = SHORTCUTS.find((s) => s.key === shortcutOf(event));
        if (!shortcut) {
            return;
        }
        event.preventDefault();
        const actions = {
            customer: () => this.selectPartner(),
            search: () => document.querySelector(".pos-search-bar input, .search-bar-container input")?.focus(),
            lineDiscount: () => this.config.axs_line_discount && this.axsLineDiscount(),
            note: () => this.config.axs_note_presets && this.axsOrderNote(),
            sets: () => this.config.axs_product_sets && this.axsChooseSet(),
            round: () => this.config.axs_rounding && this.axsRound(),
            pay: () => this.getOrder() && !this.getOrder().isEmpty() && this.pay(),
            newOrder: () => this.addNewOrder(),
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
    async addLineToOrder(vals, order, opts = {}, configure = true) {
        const line = await super.addLineToOrder(...arguments);
        const product = line?.product_id || vals.product_id;
        if (
            line &&
            this.config.axs_suggestions &&
            !this.axsSkipSuggestions &&
            product &&
            !(vals.qty < 0) &&
            this.axsRetail.suggestions[product.id]
        ) {
            const suggested = this.axsRetail.suggestions[product.id]
                .map((id) => this.axsProduct(id))
                .filter(Boolean);
            if (suggested.length) {
                const chosen = await makeAwaitable(this.dialog, SelectionPopup, {
                    title: _t("Customers also take"),
                    list: suggested.map((p) => ({
                        id: p.id,
                        label: `${p.display_name}  ${this.axsFormat(p.lst_price)}`,
                        item: p,
                    })),
                });
                if (chosen) {
                    this.axsSkipSuggestions = true;
                    try {
                        await super.addLineToOrder(
                            { product_id: chosen, product_tmpl_id: chosen.product_tmpl_id, qty: 1 },
                            order || this.getOrder(),
                            {},
                            false
                        );
                    } finally {
                        this.axsSkipSuggestions = false;
                    }
                }
            }
        }
        return line;
    },

    // ------------------------------------------------------------------ checks before payment
    /** Price of the line's product on the order's price list, before any change by the cashier. */
    axsListPrice(order, line) {
        try {
            return line.product_id.product_tmpl_id.getPrice(
                order.pricelist_id,
                line.getQuantity(),
                line.getPriceExtra?.() || 0,
                false,
                line.product_id
            );
        } catch {
            return line.product_id?.lst_price ?? line.price_unit;
        }
    },
    axsLimitProblems(order) {
        const partner = order.getPartner();
        const partnerLimit = this.config.axs_customer_max_discount
            ? this.axsRetail.partner_limits[partner?.id] || 0
            : 0;
        const minPrices = this.config.axs_min_price ? this.axsRetail.min_prices : {};
        const lines = order
            .getOrderlines()
            .filter((line) => !this.axsIsRoundingLine(line))
            .map((line) => ({
                productId: line.product_id?.id,
                name: line.getFullProductName(),
                unitPrice: line.price_unit,
                listPrice: this.axsListPrice(order, line),
                qty: line.getQuantity(),
                discount: line.getDiscount(),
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
            for (const line of order.getOrderlines()) {
                for (const lot of line.pack_lot_ids || []) {
                    if (lot.lot_name) {
                        lots.push([line.product_id.id, lot.lot_name]);
                    }
                }
            }
            if (lots.length) {
                const expired = await this.data.call("pos.config", "axs_check_lots", [[this.config.id], lots]);
                if (expired.length) {
                    this.axsAlert(_t("Expired lots"), expired.join("\n"));
                    return false;
                }
            }
        }
        return true;
    },
    async validateOrder(args = {}) {
        const order = args.order || this.getOrder();
        const config = this.config;
        if (config.axs_signature && config.axs_signature_required && order?.isToInvoice() && !order.axs_signature) {
            this.axsAlert(_t("Signature needed"), _t("Invoiced orders need the signature of the customer."));
            return false;
        }
        return super.validateOrder(...arguments);
    },
    async pay() {
        const order = this.getOrder();
        if (order && !(await this.axsCheckBeforePayment(order))) {
            return;
        }
        return super.pay(...arguments);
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
