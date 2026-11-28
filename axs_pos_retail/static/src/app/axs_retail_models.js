/** @odoo-module */
import { PosGlobalState, Order, Orderline } from "point_of_sale.models";
import Registries from "point_of_sale.Registries";
import { Gui } from "point_of_sale.Gui";
import { sprintf } from "@web/core/utils/strings";
import core from "web.core";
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
    weightVolume,
    writeFlag,
} from "@axs_pos_retail/retail_core";

const _t = core._t;
const lines = (order) => [...order.get_orderlines()];
const ORDER_FIELDS = ["axs_note", "axs_signature", "axs_signed_by", "axs_approval_log"];

const AxsRetailGlobalState = (PosGlobalState) =>
    class extends PosGlobalState {
        async after_load_server_data() {
            const res = await super.after_load_server_data(...arguments);
            this.axsRetail = { ...EMPTY_RETAIL_DATA };
            try {
                this.axsRetail = {
                    ...EMPTY_RETAIL_DATA,
                    ...(await this.env.services.rpc({
                        model: "pos.config",
                        method: "axs_retail_data",
                        args: [[this.config.id]],
                    })),
                };
            } catch {
                // offline start: the retail data comes with the next reload
            }
            applyBodyClass("axs-night", this.config.axs_night_mode && readFlag(STORAGE_NIGHT));
            applyBodyClass("axs-list-view", this.config.axs_list_view && readFlag(STORAGE_LIST));
            if (this.config.axs_shortcuts && !this.axsKeyHandler) {
                this.axsKeyHandler = (event) => this.axsOnKey(event);
                window.addEventListener("keydown", this.axsKeyHandler);
            }
            return res;
        }

        // -------------------------------------------------------------- helpers
        axsCall(method, args) {
            return this.env.services.rpc({ model: "pos.config", method, args: [[this.config.id], ...args] });
        }
        axsAlert(title, body) {
            Gui.showPopup("ErrorPopup", { title, body });
        }
        axsNotify(message) {
            Gui.showNotification(message, 3000);
        }
        async axsPopup(name, props) {
            const { confirmed, payload } = await Gui.showPopup(name, props);
            return confirmed ? payload : undefined;
        }
        async axsAsk(title, body) {
            const { confirmed } = await Gui.showPopup("ConfirmPopup", { title, body });
            return confirmed;
        }
        axsFormat(amount) {
            return this.format_currency(amount);
        }
        axsParse(value) {
            const number = parseFloat(String(value).replace(",", "."));
            return Number.isFinite(number) ? number : NaN;
        }
        axsConfigId(field) {
            const value = this.config[field];
            return Array.isArray(value) ? value[0] : value || false;
        }
        axsProduct(id) {
            return this.db.get_product_by_id(id);
        }
        axsIsReductionLine(line) {
            const ids = [
                this.axsConfigId("axs_discount_product_id"),
                this.axsConfigId("axs_coupon_product_id"),
                this.axsConfigId("axs_rounding_product_id"),
            ];
            return Boolean(line.axs_coupon_code) || ids.includes(line.get_product().id);
        }
        axsIsRoundingLine(line) {
            return line.get_product().id === this.axsConfigId("axs_rounding_product_id");
        }
        async axsAskManager(reason) {
            if (!this.axsRetail.has_pin) {
                this.axsAlert(_t("Manager approval needed"), _t("Ask a manager to set a PIN in the settings."));
                return false;
            }
            // the number popup of Odoo 16 shows a title only: explain the reason first
            const go = await Gui.showPopup("ConfirmPopup", {
                title: _t("Manager PIN needed"),
                body: reason,
                confirmText: _t("Enter PIN"),
                cancelText: _t("Cancel"),
            });
            if (!go.confirmed) {
                return false;
            }
            const pin = await this.axsPopup("NumberPopup", { title: _t("Manager PIN"), isPassword: true });
            if (!pin) {
                return false;
            }
            const result = await this.axsCall("axs_check_manager_pin", [String(pin), reason]);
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
        }

        // -------------------------------------------------------------- default customer
        add_new_order() {
            const order = super.add_new_order(...arguments);
            const partnerId = this.axsConfigId("axs_default_partner_id");
            const partner = partnerId && this.db.get_partner_by_id(partnerId);
            if (order && partner && !order.get_partner()) {
                order.set_partner(partner);
            }
            return order;
        }

        // -------------------------------------------------------------- cart actions
        async axsClearCart() {
            const order = this.get_order();
            if (!order || order.is_empty()) {
                return;
            }
            if (this.config.axs_clear_confirm &&
                !(await this.axsAsk(_t("Clear the cart?"), _t("All the lines of this order are removed.")))) {
                return;
            }
            if (this.config.axs_approve_clear && !(await this.axsAskManager(_t("Clear the cart")))) {
                return;
            }
            for (const line of lines(order)) {
                order.remove_orderline(line);
            }
        }
        async axsLineDiscount() {
            const order = this.get_order();
            const line = order && order.get_selected_orderline();
            if (!line || this.axsIsReductionLine(line)) {
                this.axsAlert(_t("Select a line"), _t("Select the product line to discount."));
                return;
            }
            const lineTotal = line.get_unit_price() * line.get_quantity();
            const value = await this.axsPopup("NumberPopup", {
                title: sprintf(_t("Line discount amount (line total %s)"), this.axsFormat(lineTotal)),
                startingValue: "",
                isInputSelected: true,
            });
            if (value === undefined || value === "") {
                return;
            }
            const amount = this.axsParse(value);
            if (!(amount > 0) || amount > lineTotal + 1e-9) {
                this.axsAlert(_t("Wrong amount"), _t("Enter an amount between 0 and the line total."));
                return;
            }
            line.set_discount(fixedToPercent(amount, lineTotal));
        }
        async axsRound() {
            const order = this.get_order();
            const product = this.axsProduct(this.axsConfigId("axs_rounding_product_id"));
            if (!order || !product) {
                return;
            }
            for (const line of lines(order).filter((l) => this.axsIsRoundingLine(l))) {
                order.remove_orderline(line);
            }
            const delta = roundingDelta(order.get_total_with_tax(), this.config.axs_rounding_step,
                this.config.axs_rounding_method);
            if (Math.abs(delta) < 0.000001) {
                this.axsNotify(_t("The total is already rounded."));
                return;
            }
            order.add_product(product, { price: delta, lst_price: delta, quantity: 1, merge: false });
        }
        async axsChooseSet() {
            const sets = this.axsRetail.sets || [];
            if (!sets.length) {
                this.axsAlert(_t("No product set"), _t("Create product sets in Point of Sale > Configuration."));
                return;
            }
            const chosen = await this.axsPopup("SelectionPopup", {
                title: _t("Add a product set"),
                list: sets.map((s) => ({ id: s.id, label: s.name, item: s })),
            });
            if (chosen) {
                this.axsAddSet(chosen);
            }
        }
        axsAddSet(productSet) {
            const order = this.get_order();
            let missing = 0;
            this.axsSkipSuggestions = true;
            try {
                for (const item of productSet.lines) {
                    const product = this.axsProduct(item.product_id);
                    if (product) {
                        order.add_product(product, { quantity: item.qty });
                    } else {
                        missing += 1;
                    }
                }
            } finally {
                this.axsSkipSuggestions = false;
            }
            if (missing) {
                this.axsAlert(_t("Some products were not added"),
                    sprintf(_t("%s products of the set are not sold in this point of sale."), missing));
            }
        }
        async axsOrderNote() {
            const order = this.get_order();
            if (!order) {
                return;
            }
            const notes = this.axsRetail.notes || [];
            let note = null;
            if (notes.length) {
                const chosen = await this.axsPopup("SelectionPopup", {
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
                note = await this.axsPopup("TextInputPopup", {
                    title: _t("Order note"),
                    startingValue: order.axs_note || "",
                    placeholder: _t("Printed on the receipt"),
                });
                if (note === undefined || note === null) {
                    return;
                }
            }
            order.axs_note = String(note).trim();
        }
        async axsSign() {
            const order = this.get_order();
            const result = await this.axsPopup("AxsSignaturePopup", {
                title: _t("Customer signature"),
                name: order.axs_signed_by || (order.get_partner() && order.get_partner().name) || "",
            });
            if (result) {
                order.axs_signature = result.signature;
                order.axs_signed_by = result.name;
            }
        }
        async axsCreatePurchase() {
            const order = this.get_order();
            const partner = order && order.get_partner();
            if (!partner) {
                this.axsAlert(_t("Vendor needed"), _t("Select the vendor as the customer of the order first."));
                return;
            }
            const data = lines(order)
                .filter((line) => !this.axsIsReductionLine(line) && line.get_quantity() > 0)
                .map((line) => ({ product_id: line.get_product().id, qty: line.get_quantity() }));
            if (!data.length) {
                this.axsAlert(_t("Empty order"), _t("Add the products to order from the vendor."));
                return;
            }
            const ok = await this.axsAsk(
                this.config.axs_purchase_confirm ? _t("Create a purchase order") : _t("Create a request for quotation"),
                sprintf(_t("The products of the cart are ordered from %s. The cart is then cleared."), partner.name)
            );
            if (!ok) {
                return;
            }
            const result = await this.axsCall("axs_create_purchase_order", [{ partner_id: partner.id, lines: data }]);
            this.removeOrder(order);
            this.add_new_order();
            this.axsNotify(sprintf(_t("Purchase document %s created."), result.name));
        }
        async axsAdvancePayment() {
            const order = this.get_order();
            const partner = order && order.get_partner();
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
                journal = await this.axsPopup("SelectionPopup", {
                    title: _t("Payment received in"),
                    list: journals.map((j) => ({ id: j.id, label: j.name, item: j })),
                });
                if (!journal) {
                    return;
                }
            }
            const amount = await this.axsPopup("NumberPopup", {
                title: sprintf(_t("Advance payment of %s (%s)"), partner.name, journal.name),
                startingValue: "",
                isInputSelected: true,
            });
            if (!amount) {
                return;
            }
            const memo = await this.axsPopup("TextInputPopup", {
                title: _t("Memo"),
                placeholder: _t("For example: deposit for order 123"),
            });
            if (memo === undefined || memo === null) {
                return;
            }
            const result = await this.axsCall("axs_register_advance", [{
                partner_id: partner.id,
                journal_id: journal.id,
                amount: this.axsParse(amount),
                memo,
            }]);
            this.axsNotify(sprintf(_t("Payment %s of %s recorded."), result.name, this.axsFormat(result.amount)));
        }
        axsToggleNight() {
            const on = !document.body.classList.contains("axs-night");
            applyBodyClass("axs-night", on);
            writeFlag(STORAGE_NIGHT, on);
        }
        axsToggleList() {
            const on = !document.body.classList.contains("axs-list-view");
            applyBodyClass("axs-list-view", on);
            writeFlag(STORAGE_LIST, on);
        }
        axsShowShortcuts() {
            Gui.showPopup("ErrorPopup", {
                title: _t("Keyboard shortcuts"),
                body: SHORTCUTS.map((s) => `${s.key}: ${_t(s.label)}`).join("\n"),
            });
        }
        async axsOnKey(event) {
            const onProducts = document.querySelector(".product-screen") &&
                document.querySelector(".product-screen").offsetParent !== null;
            if (isTyping(event) || dialogOpen() || !onProducts) {
                return;
            }
            const shortcut = SHORTCUTS.find((s) => s.key === shortcutOf(event));
            if (!shortcut) {
                return;
            }
            event.preventDefault();
            const order = this.get_order();
            const actions = {
                customer: () => document.querySelector(".actionpad .set-partner")?.click(),
                search: () => document.querySelector(".search-box input")?.focus(),
                lineDiscount: () => this.config.axs_line_discount && this.axsLineDiscount(),
                note: () => this.config.axs_note_presets && this.axsOrderNote(),
                sets: () => this.config.axs_product_sets && this.axsChooseSet(),
                round: () => this.config.axs_rounding && this.axsRound(),
                pay: () => order && !order.is_empty() && document.querySelector(".actionpad .pay")?.click(),
                newOrder: () => this.add_new_order(),
                clear: () => this.config.axs_clear_cart && this.axsClearCart(),
                help: () => this.axsShowShortcuts(),
            };
            if (actions[shortcut.action]) {
                await actions[shortcut.action]();
            }
        }

        // -------------------------------------------------------------- barcodes and suggestions
        axsProductOfBarcode(code) {
            if (!this.config.axs_extra_barcodes) {
                return null;
            }
            const id = this.axsRetail.barcodes[code];
            return id ? this.axsProduct(id) : null;
        }
        async axsSuggest(order, product) {
            const suggested = (this.axsRetail.suggestions[product.id] || [])
                .map((id) => this.axsProduct(id))
                .filter(Boolean);
            if (!suggested.length) {
                return;
            }
            const chosen = await this.axsPopup("SelectionPopup", {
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
                    order.add_product(chosen, {});
                } finally {
                    this.axsSkipSuggestions = false;
                }
            }
        }

        // -------------------------------------------------------------- checks before payment
        axsLimitProblems(order) {
            const partner = order.get_partner();
            const partnerLimit = this.config.axs_customer_max_discount
                ? this.axsRetail.partner_limits[partner && partner.id] || 0
                : 0;
            const minPrices = this.config.axs_min_price ? this.axsRetail.min_prices : {};
            const data = lines(order)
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
            return limitProblems({ lines: data, minPrices, partnerLimit, format: (v) => this.axsFormat(v) });
        }
        async axsCheckBeforePayment(order) {
            const { prices, discount } = this.axsLimitProblems(order);
            const messages = [];
            if (prices.length) {
                messages.push(_t("Below the minimum price:") + "\n" + prices.join("\n"));
            }
            if (discount) {
                messages.push(sprintf(_t("Discount above the limit of the customer: %s"), discount));
            }
            if (messages.length) {
                if (this.config.axs_approve_limits) {
                    if (!(await this.axsAskManager(messages.join("\n")))) {
                        return false;
                    }
                } else {
                    this.axsAlert(_t("Limits exceeded"), messages.join("\n\n"));
                    return false;
                }
            }
            if (this.config.axs_block_expired) {
                const lots = [];
                for (const line of lines(order)) {
                    for (const lot of line.pack_lot_lines || []) {
                        if (lot.lot_name) {
                            lots.push([line.get_product().id, lot.lot_name]);
                        }
                    }
                }
                if (lots.length) {
                    const expired = await this.axsCall("axs_check_lots", [lots]);
                    if (expired.length) {
                        this.axsAlert(_t("Expired lots"), expired.join("\n"));
                        return false;
                    }
                }
            }
            return true;
        }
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
        }
    };
Registries.Model.extend(PosGlobalState, AxsRetailGlobalState);

const AxsRetailOrderline = (Orderline) =>
    class extends Orderline {
        axsDisplayName() {
            const code = this.get_product().default_code;
            const name = this.get_full_product_name();
            return this.pos.config.axs_show_code && code && !name.startsWith(`[${code}]`) ? `[${code}] ${name}` : name;
        }
        export_for_printing() {
            const data = super.export_for_printing(...arguments);
            const code = this.get_product().default_code;
            if (this.pos.config.axs_show_code && code && data.product_name_wrapped && data.product_name_wrapped.length &&
                !data.product_name_wrapped[0].startsWith(`[${code}]`)) {
                data.product_name_wrapped = [`[${code}] ${data.product_name_wrapped[0]}`, ...data.product_name_wrapped.slice(1)];
            }
            return data;
        }
    };
Registries.Model.extend(Orderline, AxsRetailOrderline);

const AxsRetailOrder = (Order) =>
    class extends Order {
        init_from_JSON(json) {
            super.init_from_JSON(...arguments);
            for (const name of ORDER_FIELDS) {
                this[name] = json[name] || "";
            }
        }
        export_as_JSON() {
            const json = super.export_as_JSON(...arguments);
            for (const name of ORDER_FIELDS) {
                json[name] = this[name] || false;
            }
            return json;
        }
        add_product(product, options) {
            const res = super.add_product(...arguments);
            const pos = this.pos;
            if (pos.config.axs_suggestions && !pos.axsSkipSuggestions && !(options && options.quantity < 0) &&
                pos.axsRetail && pos.axsRetail.suggestions[product.id]) {
                pos.axsSuggest(this, product);
            }
            return res;
        }
        axsWeightVolume() {
            const retail = this.pos.axsRetail;
            if (!retail) {
                return { weight: 0, volume: 0 };
            }
            return weightVolume(lines(this).map((line) => ({ productId: line.get_product().id, qty: line.get_quantity() })),
                retail);
        }
        axsRetailReceipt() {
            const config = this.pos.config;
            const retail = this.pos.axsRetail;
            const data = {
                note: this.axs_note || "",
                signature: config.axs_signature && config.axs_signature_receipt && this.axs_signature
                    ? `data:image/png;base64,${this.axs_signature}` : "",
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
        }
        axsReceiptData() {
            const data = super.axsReceiptData(...arguments);
            const rounding = this.pos.axsConfigId("axs_rounding_product_id");
            if (rounding) {
                const qty = lines(this)
                    .filter((line) => line.get_product().id === rounding)
                    .reduce((sum, line) => sum + line.get_quantity(), 0);
                if (qty) {
                    const count = parseFloat(data.itemCountLabel) - qty;
                    data.itemCountLabel = this.pos.axsFormatQty(count);
                }
            }
            return data;
        }
        export_for_printing() {
            const data = super.export_for_printing(...arguments);
            data.axsRetail = this.axsRetailReceipt();
            return data;
        }
    };
Registries.Model.extend(Order, AxsRetailOrder);
