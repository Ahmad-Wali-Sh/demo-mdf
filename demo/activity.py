#!/usr/bin/env python3
"""Six weeks of an MDF and board trader, made through the API by its staff.

Run by /opt/ops/bin/app-deploy after a fresh database and before the
snapshot the hourly reset restores:

    python3 demo/activity.py http://127.0.0.1:<port>

The schema seeds the chart, the cash boxes, the warehouses, units,
categories and expense heads. The owner sets up the rest - brands, cities,
suppliers (some with an opening payable), boards (most with a half and a
third price, so each gets its "½" and "⅓" products), hardware, customers
(some with an opening receivable) and staff - then counts the opening stock
and the opening cash. Then, day by day, Friday off: purchases from
importers in afghanis and dollars; five or six sales a day - walk-ins who
pay at the counter, carpenters on credit, and orders a delivery worker
takes out, collecting the rest ("With worker") and settling when back;
halves and thirds cut from sheets as they sell; customer and supplier
payments; expenses; weekly salary sheets for the drivers, cutter and
loader, a monthly one for the office, paid in full or in parts, with an
advance taken back. The workshop sells its work on the same factors - CNC by
the minute, edge banding (navar) by the meter, miter cuts (farsi), panel
cuts, hinge drilling - each line naming the worker who did it; posting the
factor gives the worker their share, which the next salary sheet pays. The last days' deliveries are still with the workers,
and part of the month's salaries is still owed.

Every write goes through the API with the right person's login, so stock
cards, cuts, ledgers, the cash book and the journal move exactly as in real
use. Documents carry their own dates; the journal is stamped with the day
of the post, so the last step moves each journal entry to its document's
date in one transaction.

Salary periods are named "Week 1".."Week 6" and "Month 1", not after the
calendar: the hourly reset moves every date forward, and a period named
after a month would drift away from the dates beside it.

Deterministic: a fixed seed, so a rerun on a fresh database makes the same
trader.
"""
import datetime as dt
import json
import os
import random
import subprocess
import sys
import urllib.error
import urllib.request

import yaml

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:4102").rstrip("/") + "/api"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
rng = random.Random(20260925)
today = dt.date.today()
DAYS = 45
USD = 70.4

sessions = {}
current = {"who": "admin"}
seeded = {r["username"]: r["password"] for r in yaml.safe_load(open(os.path.join(ROOT, "app.yaml")))["auth"]["seed"]}


def as_(who):
    """Act as `who` from here on, signing in the first time."""
    current["who"] = who
    if who not in sessions:
        sessions[who] = {}
        call("POST", "/auth/login", {"username": who, "password": seeded[who]})


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    session = sessions.setdefault(current["who"], {})
    if session:
        headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in session.items())
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            for c in r.headers.get_all("Set-Cookie") or []:
                k, v = c.split(";", 1)[0].split("=", 1)
                session[k.strip()] = v
            raw = r.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{current['who']}: {method} {path} -> {e.code}: {e.read().decode()[:400]}\n{json.dumps(body)[:400]}")


def rows(path, query=""):
    return call("GET", f"{path}?per_page=500{query}")["data"]


def day(offset):
    return (today - dt.timedelta(days=offset)).isoformat()


def workday(offset):
    """Friday is the weekend: nothing is bought or sold."""
    return (today - dt.timedelta(days=offset)).weekday() != 4


def create(path, body):
    return call("POST", path, body)


def move(path, rid, to):
    return call("POST", f"{path}/{rid}/transition", {"to": to})


# ---- the masterfile: set up by the owner ----------------------------------------
as_("admin")
cash = {c["account_code"]: c["id"] for c in rows("/cash_accounts")}
MAIN, USDBOX, BANK = cash["1000"], cash["1010"], cash["1030"]
heads = {h["name"]: h["id"] for h in rows("/expense_heads")}
units = {u["name"]: u["id"] for u in rows("/units")}
cats = {c["name"]: c["id"] for c in rows("/product_categories")}
wh = {w["name"]: w["id"] for w in rows("/warehouses")}
MAIN_WH, SHOWROOM = wh["Main Store"], wh["Showroom"]
walk_in = next(c for c in rows("/customers") if c["is_default"])

brands = {n: create("/brands", {"name": n, "country": c})["id"] for n, c in
          [("Kronospan", "Russia"), ("Kastamonu", "Turkey"), ("Egger", "Austria"), ("Yildiz Entegre", "Turkey"),
           ("Linyi Plywood", "China"), ("Hettich", "Germany"), ("Local", "Afghanistan")]}
cities = {c["name"]: c["id"] for c in rows("/cities")}
for n, p in [("Charikar", "Parwan"), ("Jalalabad", "Nangarhar"), ("Mazar-e-Sharif", "Balkh")]:
    cities[n] = create("/cities", {"name": n, "province": p})["id"]

# (name, currency, opening payable in AFN)
SUPPLIERS = [
    ("Hairatan Board Import", "USD", 420000),
    ("Kabul Wood Market Wholesale", "AFN", 0),
    ("Herat Panel Traders", "AFN", 96000),
    ("Linyi Plywood Export", "USD", 0),
    ("Shahr-e-Naw Hardware", "AFN", 0),
]
suppliers = {}
for name, cur, ob in SUPPLIERS:
    s = create("/suppliers", {"name": name, "contact_person": "Sales desk", "phone": f"079{rng.randint(1000000, 9999999)}",
                              "country": {"USD": "Uzbekistan" if "Hairatan" in name else "China"}.get(cur, "Afghanistan"),
                              "opening_balance": ob})
    suppliers[name] = {"id": s["id"], "cur": cur}

# (name, category, brand, mm, size, colour, unit, cost, sale, half, third, min, opening, supplier)
BOARDS = [
    ("MDF 18mm White", "MDF", "Kronospan", 18, "244x183", "White", "Sheet", 1850, 2350, 1250, 850, 30, 70, "Hairatan Board Import"),
    ("MDF 16mm White", "MDF", "Kronospan", 16, "244x183", "White", "Sheet", 1650, 2100, 1120, 760, 25, 55, "Hairatan Board Import"),
    ("MDF 18mm Walnut", "MDF", "Kastamonu", 18, "244x183", "Walnut", "Sheet", 2250, 2850, 1500, 1020, 15, 40, "Hairatan Board Import"),
    ("MDF 18mm Oak", "MDF", "Kastamonu", 18, "244x183", "Oak", "Sheet", 2250, 2850, 1500, 1020, 10, 30, "Hairatan Board Import"),
    ("MDF 18mm High Gloss Grey", "MDF", "Yildiz Entegre", 18, "280x122", "Grey", "Sheet", 3350, 4200, 2200, 0, 6, 18, "Hairatan Board Import"),
    ("MDF 12mm Raw", "MDF", "Local", 12, "244x122", "Raw", "Sheet", 1150, 1500, 800, 540, 20, 45, "Kabul Wood Market Wholesale"),
    ("MDF 8mm Raw", "MDF", "Local", 8, "244x122", "Raw", "Sheet", 850, 1120, 600, 0, 15, 40, "Kabul Wood Market Wholesale"),
    ("MDF 3mm Raw", "MDF", "Local", 3, "244x122", "Raw", "Sheet", 380, 520, 280, 0, 30, 80, "Kabul Wood Market Wholesale"),
    ("HDF 3mm White Back Panel", "HDF", "Kronospan", 3, "244x183", "White", "Sheet", 420, 580, 320, 0, 30, 90, "Herat Panel Traders"),
    ("HDF 6mm Laminated Grey", "HDF", "Egger", 6, "280x207", "Grey", "Sheet", 1400, 1800, 950, 0, 10, 25, "Herat Panel Traders"),
    ("Chipboard 16mm Melamine White", "Chipboard", "Egger", 16, "280x207", "White", "Sheet", 1250, 1650, 880, 600, 20, 50, "Herat Panel Traders"),
    ("Chipboard 18mm Raw", "Chipboard", "Local", 18, "244x183", "Raw", "Sheet", 1050, 1400, 750, 0, 15, 35, "Kabul Wood Market Wholesale"),
    ("Plywood 18mm Birch", "Plywood", "Linyi Plywood", 18, "244x122", "Birch", "Sheet", 3100, 3900, 2050, 0, 8, 22, "Linyi Plywood Export"),
    ("Plywood 12mm Poplar", "Plywood", "Linyi Plywood", 12, "244x122", "Poplar", "Sheet", 1700, 2200, 1150, 0, 10, 30, "Linyi Plywood Export"),
]
# Sold as they are: no cutting.
GOODS = [
    ("Edge Band 22mm White", "Edge Banding", "Egger", None, "22mm", "White", "Meter", 9, 15, 500, 2000, "Herat Panel Traders"),
    ("Edge Band 22mm Walnut", "Edge Banding", "Egger", None, "22mm", "Walnut", "Meter", 11, 18, 300, 1200, "Herat Panel Traders"),
    ("Hinge Soft-close 35mm", "Hardware", "Hettich", None, "35mm", None, "Piece", 55, 90, 100, 400, "Shahr-e-Naw Hardware"),
    ("Drawer Slide 45cm (pair)", "Hardware", "Hettich", None, "45cm", None, "Piece", 260, 380, 30, 120, "Shahr-e-Naw Hardware"),
    ("Chipboard Screws 4x40 (box)", "Hardware", "Local", None, "4x40", None, "Box", 180, 260, 20, 60, "Shahr-e-Naw Hardware"),
]

products = {}
for i, (name, cat, br, mm, size, colour, unit, cost, sale, half, third, mn, opening, sup) in enumerate(BOARDS):
    p = create("/products", {"name": name, "category_id": cats[cat], "brand_id": brands[br], "thickness_mm": mm,
                             "size": size, "color": colour, "unit_id": units[unit], "cost_price": cost, "sale_price": sale,
                             "half_price": half, "third_price": third, "min_stock": mn, "max_stock": mn * 6,
                             "barcode": f"62100{i:05d}", "default_warehouse_id": MAIN_WH})
    products[name] = {"id": p["id"], "cost": cost, "sale": sale, "half": half, "third": third, "opening": opening,
                      "supplier": sup, "sheet": True}
for i, (name, cat, br, mm, size, colour, unit, cost, sale, mn, opening, sup) in enumerate(GOODS):
    p = create("/products", {"name": name, "category_id": cats[cat], "brand_id": brands[br], "size": size, "color": colour,
                             "unit_id": units[unit], "cost_price": cost, "sale_price": sale, "min_stock": mn, "max_stock": mn * 6,
                             "barcode": f"62199{i:05d}", "default_warehouse_id": MAIN_WH})
    products[name] = {"id": p["id"], "cost": cost, "sale": sale, "half": 0, "third": 0, "opening": opening,
                      "supplier": sup, "sheet": False}

# The workshop's work: (name, unit, price per unit, worker's commission %, who does it)
SERVICES = [
    ("CNC Cutting", "Minute", 45, 20, ["Zabih Rahmani"]),
    ("Edge Banding Service (Navar)", "Meter", 25, 15, ["Habib Noorzai"]),
    ("Miter Cut (Farsi)", "Piece", 60, 25, ["Habib Noorzai", "Sharif Hotak"]),
    ("Panel Cutting", "Cut", 20, 30, ["Sharif Hotak"]),
    ("Hinge Drilling", "Piece", 30, 25, ["Zabih Rahmani", "Habib Noorzai"]),
]
services = {}
for i, (name, unit, price, pct, _) in enumerate(SERVICES):
    p = create("/products", {"name": name, "is_service": True, "category_id": cats["Services"], "unit_id": units[unit],
                             "sale_price": price, "commission_percent": pct, "cost_price": 0,
                             "code": f"S-{i + 1:02d}", "default_warehouse_id": MAIN_WH})
    services[name] = {"id": p["id"], "price": price}

# The showroom keeps a few boards on display, with their pieces' cards.
for name in ["MDF 18mm White", "MDF 18mm Walnut", "MDF 18mm High Gloss Grey", "Chipboard 16mm Melamine White"]:
    create("/stock_items", {"product_id": products[name]["id"], "warehouse_id": SHOWROOM})


def load_cards():
    """product id -> {warehouse id -> {pieces -> card}}"""
    out = {}
    who = current["who"]
    as_("admin")
    items = rows("/stock_items")
    as_(who)
    for c in items:
        out.setdefault(c["sheet_product_id"] or c["product_id"], {}).setdefault(c["warehouse_id"], {})[c["pieces"]] = c
    return out


cards = load_cards()


def card(name, pieces=1, wh_id=MAIN_WH):
    return cards[products[name]["id"]][wh_id][pieces]


def service_card(name):
    return cards[services[name]["id"]][MAIN_WH][1]


# (name, shop, city, credit limit, opening receivable)
CUSTOMERS = [
    ("Ustad Rahim", "Rahim Carpentry", "Kabul", 150000, 38000),
    ("Haji Wahid", "Wahid Kitchen Cabinets", "Kabul", 300000, 92000),
    ("Ahmad Shah Popal", "Shah Furniture", "Kabul", 200000, 0),
    ("Qasim Najjar", "Qasim Woodwork", "Charikar", 120000, 21500),
    ("Bilal Construction", "Bilal Construction Co.", "Kabul", 500000, 0),
    ("Noor Interiors", "Noor Interiors", "Kabul", 250000, 64000),
    ("Farid Sultani", "Farid Joinery", "Kabul", 100000, 0),
    ("Aria Office Furniture", "Aria Office Furniture", "Kabul", 400000, 115000),
    ("Mirwais Doors", "Mirwais Doors & Windows", "Jalalabad", 180000, 0),
    ("Sultan Workshop", "Sultan Workshop", "Mazar-e-Sharif", 150000, 17000),
    ("Hamdard School Project", "Hamdard School (furniture project)", "Kabul", 350000, 0),
    ("Zabihullah Karimi", "Karimi Kitchens", "Kabul", 120000, 0),
]
customers = []
for name, shop, city, limit, ob in CUSTOMERS:
    c = create("/customers", {"name": name, "shop_name": shop, "phone": f"078{rng.randint(1000000, 9999999)}",
                              "city_id": cities[city], "credit_limit": limit, "opening_balance": ob})
    customers.append({"id": c["id"], "name": name})

# (name, position, basis, rate, delivery worker, phone)
STAFF = [
    ("Karim Ahmadzai", "Driver", "weekly", 3500, True),
    ("Jawad Noori", "Driver", "weekly", 3200, True),
    ("Sharif Hotak", "Panel saw operator", "weekly", 4200, False),
    ("Hamid Sadat", "Loader", "daily", 450, False),
    ("Naqib Ullah", "Loader", "daily", 400, False),
    ("Mariam Rahimi", "Accountant", "monthly", 18000, False),
    ("Farhad Azizi", "Storekeeper", "monthly", 13500, False),
    ("Omid Karimi", "Sales counter", "monthly", 15000, False),
    # The workshop: a small wage and a share of the work they do.
    ("Zabih Rahmani", "CNC operator", "weekly", 2500, False),
    ("Habib Noorzai", "Edge banding and miter", "weekly", 1500, False),
]
staff = {}
for name, pos, basis, rate, driver in STAFF:
    e = create("/employees", {"name": name, "position": pos, "pay_basis": basis, "pay_rate": rate,
                              "is_delivery_worker": driver, "phone": f"070{rng.randint(1000000, 9999999)}",
                              "hire_date": day(rng.randint(200, 900))})
    staff[name] = {"id": e["id"], "basis": basis, "rate": rate}
DRIVERS = ["Karim Ahmadzai", "Jawad Noori"]

# ---- opening stock and cash, counted on the first day ------------------------------
as_("store")
lines = [{"stock_item_id": card(n)["id"], "quantity": p["opening"], "cost_price": p["cost"]} for n, p in products.items()]
# Loose pieces left over on the shelf.
for n, pieces, qty in [("MDF 18mm White", 2, 3), ("MDF 18mm White", 3, 2), ("MDF 16mm White", 2, 1), ("MDF 12mm Raw", 3, 4)]:
    lines.append({"stock_item_id": card(n, pieces)["id"], "quantity": qty, "cost_price": round(products[n]["cost"] / pieces, 2)})
se = create("/stock_entries", {"entry_date": day(DAYS), "direction": "stock_in", "reason": "opening",
                               "note": "Opening count", "stock_entry_lines": lines})
as_("admin")
move("/stock_entries", se["id"], "posted")
opening_cash = {MAIN: (380000, 1), USDBOX: (2600, USD), BANK: (950000, 1)}
for box, (amount, rate) in opening_cash.items():
    acct = call("GET", f"/cash_accounts/{box}")
    call("PUT", f"/cash_accounts/{box}", {k: acct[k] for k in ("name", "kind", "currency", "account_code", "active", "is_default")}
         | {"opening_balance": amount, "opening_rate": rate})
call("POST", "/accounting/entries", {
    "date": day(DAYS), "memo": "Opening cash and bank",
    "lines": [{"account": {MAIN: "1000", USDBOX: "1010", BANK: "1030"}[b], "debit": round(a * r, 2)} for b, (a, r) in opening_cash.items()]
             + [{"account": "3000", "credit": round(sum(a * r for a, r in opening_cash.values()), 2)}]})

# ---- the day's work -------------------------------------------------------------------
WALKIN_NAMES = ["Abdul Basir", "Gul Agha", "Rohullah", "Sayed Jalal", "Waheed", "Nasir Ahmad", "Hekmatullah",
                "Shafiq", "Mohammad Nabi", "Qudratullah", "Ahmad Zia", "Fawad"]
unsettled = []   # (offset, sale) sent with a worker, settled on their next working day
invoices = cuts = 0


def buy(offset, supplier, picks):
    as_("store")
    sup = suppliers[supplier]
    rate = USD if sup["cur"] == "USD" else 1
    body = [{"stock_item_id": card(n)["id"], "quantity": q,
             "price": round(products[n]["cost"] * rng.uniform(0.97, 1.03) / rate, 2 if rate != 1 else 0)} for n, q in picks]
    doc = create("/purchases", {"supplier_id": sup["id"], "purchase_date": day(offset), "bill_no": f"B-{rng.randint(10000, 99999)}",
                                "currency": sup["cur"], "exchange_rate": rate, "freight": 0 if rate != 1 else 0,
                                "purchase_lines": body})
    as_("admin")
    return move("/purchases", doc["id"], "posted")


def pick_lines(n, pieces_ok=True):
    """n lines of what a carpenter buys: sheets, often a half or a third, edge band, hardware."""
    out = []
    chosen = rng.sample(list(products), n)
    for name in chosen:
        p = products[name]
        if not p["sheet"]:
            qty = rng.choice([20, 30, 50, 100]) if "Edge" in name else rng.choice([4, 6, 10, 20])
            out.append((name, 1, qty, p["sale"]))
            continue
        roll = rng.random()
        if pieces_ok and p["half"] and roll < 0.28:
            out.append((name, 2, rng.choice([1, 1, 1, 2, 3]), p["half"]))
        elif pieces_ok and p["third"] and roll < 0.42:
            out.append((name, 3, rng.choice([1, 1, 2, 4]), p["third"]))
        else:
            out.append((name, 1, rng.choice([1, 2, 2, 3, 4, 6, 10]), p["sale"]))
    return out


def service_lines(n):
    """n lines of workshop work, each with who did it."""
    out = []
    for name, unit, price, _, workers in rng.sample(SERVICES, n):
        qty = {"Minute": rng.choice([15, 20, 30, 45, 60, 90]), "Meter": rng.choice([10, 18, 25, 40, 60]),
               "Piece": rng.choice([4, 6, 8, 12, 20]), "Cut": rng.choice([6, 10, 14, 20, 30])}[unit]
        out.append({"stock_item_id": service_card(name)["id"], "quantity": qty, "price": price,
                    "worker_id": staff[rng.choice(workers)]["id"]})
    return out


def sell(offset, kind):
    """kind: walkin | credit | delivery | later | service (the customer brought their own boards)"""
    global invoices, cuts
    as_("manager")
    cust = walk_in if kind in ("walkin", "service") else rng.choice(customers)
    n = rng.choice([1, 1, 2, 2, 3]) if kind == "walkin" else rng.choice([2, 3, 3, 4, 5])
    # Service lines first: a line refused for stock is dropped from the end.
    body_lines = []
    if kind == "service":
        body_lines = service_lines(rng.choice([1, 2, 2, 3]))
        n = 0
    elif rng.random() < (0.25 if kind == "walkin" else 0.45):
        body_lines = service_lines(rng.choice([1, 1, 2]))
    for name, pieces, qty, price in (pick_lines(n) if n else []):
        c = card(name, pieces)
        if float(c["available"]) < qty:
            continue
        c["available"] = float(c["available"]) - qty   # a rough local count; the server holds the truth
        body_lines.append({"stock_item_id": c["id"], "quantity": qty, "price": price})
    if not body_lines:
        return None
    total = sum(l["quantity"] * l["price"] for l in body_lines)
    doc = {"customer_id": cust["id"], "sale_date": day(offset), "warehouse_id": MAIN_WH, "currency": "AFN",
           "exchange_rate": 1, "cash_account_id": MAIN, "sale_lines": body_lines}
    if kind in ("walkin", "service"):
        doc |= {"customer_name": rng.choice(WALKIN_NAMES), "customer_phone": f"079{rng.randint(1000000, 9999999)}",
                "paid_now": total}
        if kind == "service":
            doc["note"] = "Customer's own boards"
    elif kind == "credit":
        doc |= {"paid_now": rng.choice([0, 0, round(total * 0.3, -2), round(total * 0.5, -2)]),
                "due_date": day(offset - 30)}
    elif kind == "delivery":
        doc |= {"delivery_worker_id": staff[rng.choice(DRIVERS)]["id"],
                "paid_now": rng.choice([0, 0, round(total * 0.2, -2), round(total * 0.5, -2)]),
                "note": "Deliver to the workshop"}
    elif kind == "later":
        doc |= {"goods_taken": False, "paid_now": round(total * 0.5, -2), "note": "Customer collects tomorrow"}
    if total > 60000 and rng.random() < 0.5:
        doc["discount_amount"] = round(total * 0.02, -2)
    def payment(doc):
        # Paid in full, part paid or on credit - what the factor's form asks.
        net = sum(l["quantity"] * l["price"] for l in doc["sale_lines"]) - doc.get("discount_amount", 0)
        if kind in ("walkin", "service"):
            doc["paid_now"] = net
        if kind == "delivery" and doc.get("paid_now", 0) >= net:
            doc["paid_now"] = 0   # the worker collects it all
        paid = doc.get("paid_now", 0)
        doc["payment"] = "credit" if paid == 0 else "full" if paid >= net else "part"
    # The local count does not follow the sheets a half or third cuts, so the
    # server can still say "not enough": drop the last line and try again.
    while True:
        payment(doc)
        try:
            s = create("/sales", doc)
            break
        except SystemExit as e:
            if "does not hold enough" not in str(e):
                raise
            doc["sale_lines"] = doc["sale_lines"][:-1]
            if not doc["sale_lines"]:
                return None
            total = sum(l["quantity"] * l["price"] for l in doc["sale_lines"])
            doc["paid_now"] = total if kind in ("walkin", "service") else min(doc.get("paid_now", 0), total)
            doc.pop("discount_amount", None)
    invoices += 1
    s = move("/sales", s["id"], "posted")
    if kind == "delivery":
        unsettled.append((offset, s))
    if kind == "later":
        later.append((offset, s))
    return s


later = []


def settle(offset, due):
    """A worker back with the money of every sale they took out."""
    as_("cashier")
    by_worker = {}
    for _, s in due:
        by_worker.setdefault(s["delivery_worker_id"], []).append(s)
    for worker, sales in by_worker.items():
        lines = []
        for s in sales:
            owed = float(s["worker_amount"])
            short = rng.random() < 0.12
            amount = round(owed * 0.6, -2) if short else owed
            lines.append({"sale_id": s["id"], "amount": amount, "closes": True,
                          "memo": "Customer will pay the rest at the shop" if short else ""})
        create("/worker_settlements", {"delivery_worker_id": worker, "settlement_date": day(offset), "currency": "AFN",
                                       "exchange_rate": 1, "cash_account_id": MAIN, "worker_settlement_lines": lines})


def collect(offset):
    """A few customers pay against their open factors."""
    as_("accounts")
    open_sales = [s for s in rows("/sales", "&f[status]=posted") if float(s["balance_due"]) > 500
                  and s["customer_id"] != walk_in["id"] and float(s["worker_pending"]) == 0]
    for s in rng.sample(open_sales, min(len(open_sales), rng.choice([1, 2, 3]))):
        amount = float(s["balance_due"]) if rng.random() < 0.6 else round(float(s["balance_due"]) * 0.5, -2)
        if amount <= 0:
            continue
        create("/customer_payments", {"customer_id": s["customer_id"], "sale_id": s["id"], "payment_date": day(offset),
                                      "method": rng.choice(["cash", "cash", "bank_transfer", "hawala"]), "currency": "AFN",
                                      "exchange_rate": 1, "amount": amount, "cash_account_id": MAIN if rng.random() < 0.7 else BANK})


def pay_supplier(offset, supplier, amount_afn, purchase=None):
    as_("accounts")
    sup = suppliers[supplier]
    # Against the purchase factor it pays, with the company's own bill number.
    against = {"purchase_id": purchase["id"], "bill_no": purchase["bill_no"]} if purchase else {}
    if sup["cur"] == "USD":
        usd = round(amount_afn / USD, 0)
        box = float(call("GET", f"/cash_accounts/{USDBOX}")["balance"])
        if box < usd:
            # Dollars bought from the sarafi with afghanis from the main box.
            need = round(usd - box + 500, -2)
            create("/account_transfers", {"transfer_date": day(offset), "from_account_id": MAIN, "to_account_id": USDBOX,
                                          "amount_sent": round(need * USD, 0), "amount_received": need, "exchange_rate": USD,
                                          "note": "Dollars bought at the sarafi"})
        create("/supplier_payments", {"supplier_id": sup["id"], "payment_date": day(offset), "method": "hawala",
                                      "currency": "USD", "exchange_rate": USD, "amount": usd,
                                      "cash_account_id": USDBOX, "ref_no": f"HW-{rng.randint(1000, 9999)}", **against})
    else:
        create("/supplier_payments", {"supplier_id": sup["id"], "payment_date": day(offset), "method": "cash",
                                      "currency": "AFN", "exchange_rate": 1, "amount": amount_afn, "cash_account_id": MAIN, **against})


def expense(offset, description, lines):
    as_("accounts")
    create("/expenses", {"expense_date": day(offset), "description": description, "currency": "AFN", "exchange_rate": 1,
                         "expense_lines": [{"expense_head_id": heads[h], "cash_account_id": MAIN, "amount": a, "memo": m}
                                           for h, a, m in lines]})


def salary_sheet(offset, period, basis, lines, approve=True):
    as_("accounts")
    sh = create("/payrolls", {"period": period, "pay_basis": basis, "sheet_date": day(offset),
                              "from_date": day(offset + (6 if basis == "weekly" else 29)), "to_date": day(offset),
                              "payroll_lines": lines})
    if approve:
        move("/payrolls", sh["id"], "approved")
    return sh


def pay_salaries(offset, sheet_id, how):
    """how: name -> 'full' | 'half' | 'none'"""
    as_("accounts")
    for l in rows("/payroll_lines", f"&f[payroll]={sheet_id}"):
        name = next(n for n, s in staff.items() if s["id"] == l["employee_id"])
        mode = how.get(name, "full")
        owed = float(l["owed"])
        if mode == "none" or owed <= 0:
            continue
        amount = owed if mode == "full" else round(owed / 2, -2)
        create("/salary_payments", {"payroll_line_id": l["id"], "amount": amount, "payment_date": day(offset),
                                    "cash_account_id": MAIN, "note": "" if mode == "full" else "First part"})


# Purchases on a rhythm; restock what is running low.
week = 0
month_sheet = None
advance_back = {"Karim Ahmadzai": False}
transfers = {"out": False, "back": False}
for offset in range(DAYS - 1, -1, -1):
    if not workday(offset):
        continue
    weekday = (today - dt.timedelta(days=offset)).weekday()
    cards = load_cards()

    # The worker comes back with yesterday's collections.
    due = [u for u in unsettled if u[0] > offset]
    if due and offset > 2:   # the last three days' drivers have not settled yet
        settle(offset, due)
        unsettled[:] = [u for u in unsettled if u[0] <= offset]
    # Goods collected by customers who bought the day before.
    for o, s in [x for x in later if x[0] > offset]:
        as_("store")
        sl = rows("/sale_lines", f"&f[sale]={s['id']}")
        create("/sale_deliveries", {"sale_id": s["id"], "delivery_date": day(offset), "delivered_by": "Customer's own truck",
                                    "sale_delivery_lines": [{"stock_item_id": l["stock_item_id"], "quantity": l["quantity"]}
                                                            for l in sl if not l["is_service"]]})
        later.remove((o, s))
        cards = load_cards()

    # Buying: whatever is below its minimum, from its supplier.
    if weekday in (0, 3) or offset == DAYS - 1:
        low = {}
        for name, p in products.items():
            c = card(name)
            if float(c["quantity"]) < p["opening"] * 0.55:
                low.setdefault(p["supplier"], []).append((name, max(int(p["opening"] * 0.8) - int(float(c["quantity"])), 5)))
        for supplier, picks in low.items():
            doc = buy(offset, supplier, picks)
            if rng.random() < 0.6:
                pay_supplier(max(offset - 2, 0), supplier, min(round(float(doc["net_total_base"]) * rng.choice([0.4, 0.5, 1.0]), -3), float(doc["net_total_base"])),
                             purchase=doc if rng.random() < 0.85 else None)
        cards = load_cards()

    # Selling.
    for _ in range(rng.choice([4, 5, 5, 6, 7])):
        kind = rng.choices(["walkin", "credit", "delivery", "later", "service"], [38, 26, 28, 3, 5])[0]
        sell(offset, kind)

    if offset % 3 == 0:
        collect(offset)

    # Expenses.
    if offset == DAYS - 2:
        expense(offset, "Shop and store rent", [("Rent", 85000, "Main store and showroom")])
    if offset == 15:
        expense(offset, "Shop and store rent", [("Rent", 85000, "Main store and showroom")])
    if weekday == 2:
        expense(offset, "Truck fuel and loading", [("Transport and Loading", rng.choice([4200, 5100, 6300]), "Diesel"),
                                                   ("Transport and Loading", 1500, "Loading at Hairatan yard")])
    if offset in (30, 9):
        expense(offset, "Saw blades and edge-banding glue", [("Cutting and Workshop", 7800, "Two blades"),
                                                             ("Cutting and Workshop", 2400, "Hot-melt glue")])
    if offset == 20:
        expense(offset, "Electricity bill", [("Utilities", 12600, "Breshna")])
    if offset == 25:
        as_("accounts")
        create("/salary_advances", {"employee_id": staff["Farhad Azizi"]["id"], "amount": 4000, "cash_account_id": MAIN,
                                    "advance_date": day(offset), "note": "Family wedding"})
        create("/salary_advances", {"employee_id": staff["Karim Ahmadzai"]["id"], "amount": 1500, "cash_account_id": MAIN,
                                    "advance_date": day(offset)})

    # Thursday: the week's salaries - drivers, cutter, loaders.
    if weekday == 3:
        week += 1
        lines = []
        for name, s in staff.items():
            if s["basis"] == "weekly":
                days = rng.choice([7, 7, 7, 6])
                # Karim's advance comes back on the first week after it.
                back = 0
                if name == "Karim Ahmadzai" and offset < 25 and not advance_back["Karim Ahmadzai"]:
                    back, advance_back["Karim Ahmadzai"] = 1500, True
                lines.append({"employee_id": s["id"], "days": days, "rate": round(s["rate"] / 7, 2),
                              "bonus": rng.choice([0, 0, 300]), "deduction": 0, "advance_recovered": back})
            elif s["basis"] == "daily":
                lines.append({"employee_id": s["id"], "days": rng.choice([5, 6, 6]), "rate": s["rate"],
                              "bonus": 0, "deduction": 0, "advance_recovered": 0})
        sh = salary_sheet(offset, f"Week {week}", "weekly", lines)
        if offset > 6:
            pay_salaries(offset, sh["id"], {})
        else:
            # This week: the drivers were paid, the loaders are owed, the cutter got half.
            pay_salaries(offset, sh["id"], {"Hamid Sadat": "none", "Naqib Ullah": "none", "Sharif Hotak": "half"})

    # The office's month, approved 12 days ago and paid in parts since.
    if offset == 12:
        lines = [{"employee_id": staff[n]["id"], "days": d, "rate": round(staff[n]["rate"] / 30, 2),
                  "bonus": b, "deduction": ded, "advance_recovered": adv}
                 for n, d, b, ded, adv in [("Mariam Rahimi", 30, 1000, 0, 0), ("Farhad Azizi", 30, 0, 0, 4000),
                                           ("Omid Karimi", 28, 500, 0, 0)]]
        month_sheet = salary_sheet(offset, "Month 1", "monthly", lines)
        pay_salaries(offset, month_sheet["id"], {"Omid Karimi": "half", "Farhad Azizi": "none"})
    if offset == 5 and month_sheet:
        pay_salaries(offset, month_sheet["id"], {"Mariam Rahimi": "none", "Farhad Azizi": "half"})

    # Money from the sales department's factors, taken at this counter.
    if offset in (33, 18, 4):
        as_("cashier")
        create("/factor_payments", {"payment_date": day(offset), "factor_no": f"SD-{rng.randint(3000, 3999)}",
                                    "customer_name": rng.choice(WALKIN_NAMES), "method": "cash", "currency": "AFN",
                                    "exchange_rate": 1, "amount": rng.choice([18500, 26000, 41200]), "cash_account_id": MAIN})
    if offset == 22:
        as_("accounts")
        create("/account_transfers", {"transfer_date": day(offset), "from_account_id": MAIN, "to_account_id": BANK,
                                      "amount_sent": 250000, "amount_received": 250000, "exchange_rate": 1,
                                      "note": "Cash deposited at the bank"})
    # Any workday from two weeks back: offset 16 itself may be a Friday.
    if offset <= 16 and not transfers["out"]:
        transfers["out"] = True
        as_("store")
        create("/stock_transfers", {"transfer_date": day(offset), "carried_by": "Karim Ahmadzai", "note": "Showroom display",
                                    "from_warehouse_id": MAIN_WH, "to_warehouse_id": SHOWROOM,
                                    "stock_transfer_lines": [
                                        {"from_item_id": card(n)["id"], "quantity": q}
                                        for n, q in [("MDF 18mm White", 4), ("MDF 18mm Walnut", 3), ("MDF 18mm High Gloss Grey", 2),
                                                     ("Chipboard 16mm Melamine White", 3)]]})
    if offset <= 6 and not transfers["back"]:
        transfers["back"] = True
        as_("store")
        create("/stock_transfers", {"transfer_date": day(offset), "carried_by": "Karim Ahmadzai", "note": "Back from the showroom",
                                    "from_warehouse_id": SHOWROOM, "to_warehouse_id": MAIN_WH,
                                    "stock_transfer_lines": [{"from_item_id": card("MDF 18mm White", 1, SHOWROOM)["id"], "quantity": 1}]})

# Something comes back, and something breaks.
as_("manager")
for s in [x for x in rows("/sales", "&f[status]=posted") if x["customer_id"] != walk_in["id"] and float(x["worker_pending"]) == 0]:
    sl = next((l for l in rows("/sale_lines", f"&f[sale]={s['id']}") if not l["is_service"]), None)
    if sl:
        break
r = create("/sale_returns", {"customer_id": s["customer_id"], "sale_id": s["id"], "return_date": day(8), "warehouse_id": MAIN_WH,
                             "currency": "AFN", "exchange_rate": 1, "reason": "Wrong colour",
                             "sale_return_lines": [{"stock_item_id": sl["stock_item_id"], "quantity": 1, "price": sl["price"]}]})
move("/sale_returns", r["id"], "posted")
as_("store")
se = create("/stock_entries", {"entry_date": day(10), "direction": "stock_out", "reason": "damage", "note": "Corner broken in unloading",
                               "stock_entry_lines": [{"stock_item_id": card("MDF 18mm Oak")["id"], "quantity": 1,
                                                      "cost_price": products["MDF 18mm Oak"]["cost"]}]})
as_("admin")
move("/stock_entries", se["id"], "posted")
# Today: a quotation still in draft at the counter.
as_("manager")
cards = load_cards()
create("/sales", {"customer_id": customers[4]["id"], "sale_date": day(0), "warehouse_id": MAIN_WH, "currency": "AFN",
                  "exchange_rate": 1, "cash_account_id": MAIN, "payment": "credit", "note": "Waiting for the customer to confirm colours",
                  "sale_lines": [{"stock_item_id": card("MDF 18mm Walnut")["id"], "quantity": 6, "price": 2850},
                                 {"stock_item_id": card("Edge Band 22mm Walnut")["id"], "quantity": 100, "price": 18}]})

# ---- the journal onto the documents' own dates ---------------------------------------
DATES = {
    "purchases": ("purchases", "purchase_date"),
    "purchase_returns": ("purchase_returns", "return_date"),
    "sales": ("sales", "sale_date"),
    "sale_returns": ("sale_returns", "return_date"),
    "stock_entries": ("stock_entries", "entry_date"),
    "customer_payments": ("customer_payments", "payment_date"),
    "supplier_payments": ("supplier_payments", "payment_date"),
    "factor_payments": ("factor_payments", "payment_date"),
    "account_transfers": ("account_transfers", "transfer_date"),
    "salary_advances": ("salary_advances", "advance_date"),
    "salary_payments": ("salary_payments", "payment_date"),
    "payrolls": ("payrolls", "sheet_date"),
    "expenses": ("expenses", "expense_date"),
}
LINES = {
    "worker_settlement_lines": ("worker_settlements", "worker_settlement_id", "settlement_date"),
    "expense_lines": ("expenses", "expense_id", "expense_date"),
}
sql = ["BEGIN;"]
for src, (table, col) in DATES.items():
    sql.append(f"UPDATE journal_entries e SET entry_date = d.{col} FROM {table} d "
               f"WHERE e.source_table = '{src}' AND e.source_id = d.id AND e.reverses_id IS NULL;")
for src, (table, fk, col) in LINES.items():
    sql.append(f"UPDATE journal_entries e SET entry_date = d.{col} FROM {src} l JOIN {table} d ON d.id = l.{fk} "
               f"WHERE e.source_table = '{src}' AND e.source_id = l.id;")
for src in ("customers", "suppliers", "cash_accounts"):
    sql.append(f"UPDATE journal_entries SET entry_date = '{day(DAYS)}' WHERE source_table = '{src}';")
sql.append("COMMIT;")
env_file = os.path.join(ROOT, ".env")
url = next(l.split("=", 1)[1].strip() for l in open(env_file) if l.startswith("DATABASE_URL="))
subprocess.run(["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "--dbname", url], input="\n".join(sql), text=True,
               check=True, stdout=subprocess.DEVNULL)
left = subprocess.run(["psql", "-X", "-At", "--dbname", url, "-c",
                                  "SELECT source_table, count(*) FROM journal_entries WHERE entry_date = to_char(CURRENT_DATE, 'YYYY-MM-DD') GROUP BY 1"],
                                 capture_output=True, text=True).stdout.strip()

print(f"demo activity: {len(products)} products, {len(customers)} customers, {invoices} sales over {DAYS} days, "
      f"{len(unsettled)} still with workers; journal entries dated today: {left or 'none'}")
