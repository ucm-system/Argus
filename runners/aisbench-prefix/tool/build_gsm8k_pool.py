#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建 Runner 默认的 10,000 条 GSM8K 风格题库（可离线、可复现）。

默认输出 `GSM8K-10k.jsonl`：
  * 前 1,319 行逐字节保留上游 GSM8K.jsonl 的真实题目；
  * 其余行由内置模板确定性生成（--seed 固定），每行都是
    `{"question": "...", "answer": "... #### N"}` 的 GSM8K 格式；
  * 所有生成题的最终答案都是整数，answer 带计算步骤与 `#### 最终值`。

用法（在 tool/ 目录或任意目录）：
    python3 build_gsm8k_pool.py
    python3 build_gsm8k_pool.py --total 10000 --seed 20261225 \
        --base GSM8K.jsonl --out GSM8K-10k.jsonl

说明：合成题只用于压测/前缀缓存数据，不当作真实 GSM8K 评测基准报告分数。
同参数同 seed 输出逐字节相同。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys

NAMES = [
    "Maya", "Liam", "Sofia", "Noah", "Ava", "Ethan", "Zara", "Owen", "Priya",
    "Diego", "Hana", "Lucas", "Mia", "Aarav", "Chloe", "Mateo", "Nora",
    "Samuel", "Leila", "Jonah", "Grace", "Ravi", "Emma", "Caleb", "Aisha",
    "Leo", "Nina", "Tariq", "Ivy", "Omar", "Ruby", "Felix", "Amara", "Hugo",
    "Lena", "Kai", "Tessa", "Milo", "Sana", "Eli", "Freya", "Nico", "Dara",
    "Wren", "Arjun", "Bella", "Cyrus", "Elena", "Finn", "Gia", "Haruto",
    "Ines", "Jude", "Kira", "Luca", "Mina", "Nate", "Opal", "Pablo", "Quinn",
    "Rosa", "Seth", "Tara", "Uma", "Victor", "Willa", "Yusuf", "Zoe",
    "Amir", "Beth", "Cora", "Drew", "Esme", "Faisal", "Gwen", "Hector",
    "Iris", "Jasper", "Khadija", "Luis", "Maeve", "Nikhil", "Olive", "Pia",
]
HE_SHE = ["he", "she"]
HIS_HER = ["his", "her"]

ITEMS_PLURAL = [
    "notebooks", "pencils", "marbles", "stickers", "candles", "apples",
    "oranges", "bananas", "cookies", "bottles", "pens", "books", "cards",
    "tickets", "erasers", "markers", "buttons", "ribbons", "shells", "coins",
    "flowers", "plants", "cups", "plates", "chairs", "tables", "bags",
    "hats", "scarves", "jackets", "shirts", "posters", "photos", "paintings",
    "keys", "puzzles", "balloons", "kites", "lollipops", "toy cars",
    "seed packets", "paint tubes", "pencil boxes",
]
ITEMS_SINGULAR = [
    "backpack", "bicycle", "camera", "watch", "jacket", "laptop", "chair",
    "table", "lamp", "rug", "guitar", "kettle", "helmet", "scooter", "desk",
    "book", "painting", "printer", "fan", "microwave", "suitcase", "violin",
]
ACTIVITIES = [
    "soccer", "basketball", "chess", "tennis", "volleyball", "swimming",
    "baseball", "badminton", "hockey", "drama", "music", "art", "debate",
    "robotics", "track", "cycling", "dance", "chess club", "science club",
]
CITIES = [
    "Riverton", "Lakeside", "Maplewood", "Fairview", "Springdale", "Oakridge",
    "Hillcrest", "Brookfield", "Sunnyvale", "Cedarville", "Westport",
    "Clearwater", "Pinehurst", "Meadowbrook", "Stonebridge", "Northfield",
    "Redwood", "Silverton", "Greenville", "Harborview", "Ashford", "Benton",
]
FOODS = [
    "pancakes", "muffins", "cookies", "soup", "lasagna", "dumplings",
    "waffles", "brownies", "pasta", "rice", "bread", "cakes",
]
ITEMS_WORKERS = [
    "widgets", "candles", "buttons", "cards", "pencils", "bottles",
    "puzzles", "toy cars", "notebooks", "scarves",
]


def _ann(expr: str, value: int) -> str:
    return f"<<{expr}={value}>>{value}"


def t_buy_change(rng):
    name = rng.choice(NAMES)
    item1, item2 = rng.sample(ITEMS_PLURAL, 2)
    a, b = rng.randint(2, 9), rng.randint(2, 9)
    p1, p2 = rng.randint(2, 15), rng.randint(2, 25)
    cost1, cost2 = a * p1, b * p2
    total = cost1 + cost2
    change = rng.randint(1, 60)
    bill = total + change
    q = (f"{name} buys {a} {item1} at ${p1} each and {b} {item2} at ${p2} each. "
         f"{name} pays with a ${bill} bill. How much change does {name} receive?")
    ans = (
        f"{name} spends {a} * {p1} = {_ann(f'{a}*{p1}', cost1)} dollars on {item1}.\n"
        f"{name} spends {b} * {p2} = {_ann(f'{b}*{p2}', cost2)} dollars on {item2}.\n"
        f"The total cost is {cost1} + {cost2} = {_ann(f'{cost1}+{cost2}', total)} dollars.\n"
        f"{name} receives {bill} - {total} = {_ann(f'{bill}-{total}', change)} dollars in change.\n"
        f"#### {change}"
    )
    return q, ans


def t_discount_tax(rng):
    item = rng.choice(ITEMS_SINGULAR)
    price = rng.choice([100, 200, 240, 300, 400, 500, 600, 800, 1000, 1200])
    discount = rng.choice([10, 20, 25, 50])
    if price * discount % 100 != 0:
        return None
    sale = price * (100 - discount) // 100
    tax_pct = rng.choice([5, 10, 15, 20])
    if sale * tax_pct % 100 != 0:
        return None
    tax = sale * tax_pct // 100
    final = sale + tax
    q = (f"A {item} is priced at ${price}. The store offers a {discount}% discount, "
         f"and {tax_pct}% tax is charged on the discounted price. "
         f"What is the final price of the {item} in dollars?")
    ans = (
        f"The discount is {price} * {discount}% = {_ann(f'{price}*{discount}/100', price * discount // 100)} dollars.\n"
        f"The discounted price is {price} - {price * discount // 100} = {_ann(f'{price}-{price * discount // 100}', sale)} dollars.\n"
        f"The tax is {sale} * {tax_pct}% = {_ann(f'{sale}*{tax_pct}/100', tax)} dollars.\n"
        f"The final price is {sale} + {tax} = {_ann(f'{sale}+{tax}', final)} dollars.\n"
        f"#### {final}"
    )
    return q, ans


def t_speed_left(rng):
    name = rng.choice(NAMES)
    city_a, city_b = rng.sample(CITIES, 2)
    speed = rng.randint(30, 75)
    hours = rng.randint(1, 5)
    left = rng.randint(5, 120)
    dist = speed * hours + left
    unit = rng.choice(["miles", "kilometers"])
    q = (f"{name} is driving from {city_a} to {city_b}, a distance of {dist} {unit}. "
         f"{name} travels at a constant speed of {speed} {unit} per hour. "
         f"How many {unit} does {name} have left after {hours} hours?")
    traveled = speed * hours
    ans = (
        f"In {hours} hours, {name} travels {speed} * {hours} = {_ann(f'{speed}*{hours}', traveled)} {unit}.\n"
        f"The remaining distance is {dist} - {traveled} = {_ann(f'{dist}-{traveled}', left)} {unit}.\n"
        f"#### {left}"
    )
    return q, ans


def t_workers(rng):
    item = rng.choice(ITEMS_WORKERS)
    n = rng.randint(2, 8)
    days = rng.randint(2, 10)
    per = rng.randint(2, 12)
    total = n * days * per
    m = rng.randint(1, 10)
    days2 = rng.randint(1, 10)
    result = per * m * days2
    q = (f"{n} machines produce {total} {item} in {days} days. "
         f"At the same rate, how many {item} will {m} machines produce in {days2} days?")
    ans = (
        f"{n} machines produce {total} / {days} = {_ann(f'{total}/{days}', total // days)} {item} per day.\n"
        f"Each machine produces {total // days} / {n} = {_ann(f'{total // days}/{n}', per)} {item} per day.\n"
        f"{m} machines produce {per} * {m} = {_ann(f'{per}*{m}', per * m)} {item} per day.\n"
        f"In {days2} days they produce {per * m} * {days2} = {_ann(f'{per * m}*{days2}', result)} {item}.\n"
        f"#### {result}"
    )
    return q, ans


def t_fraction_students(rng):
    den = rng.choice([4, 5, 6, 8, 10, 12])
    num = rng.randint(1, den - 1)
    if math.gcd(num, den) != 1:
        return None
    k = rng.randint(2, 12)
    total = den * k
    part = num * k
    rest = total - part
    activity = rng.choice(ACTIVITIES)
    q = (f"There are {total} students in a class. {num}/{den} of the students play {activity}. "
         f"How many students do not play {activity}?")
    ans = (
        f"{num}/{den} of {total} is {total} * {num} / {den} = {_ann(f'{total}*{num}/{den}', part)} students.\n"
        f"The number who do not play {activity} is {total} - {part} = {_ann(f'{total}-{part}', rest)}.\n"
        f"#### {rest}"
    )
    return q, ans


def t_ratio(rng):
    item_a, item_b = rng.sample(ITEMS_PLURAL, 2)
    r1 = rng.randint(2, 8)
    r2 = rng.randint(1, 9)
    if math.gcd(r1, r2) != 1 or r1 == r2:
        return None
    k = rng.randint(2, 25)
    a_total, b_total = r1 * k, r2 * k
    q = (f"The ratio of {item_a} to {item_b} in a box is {r1}:{r2}. "
         f"If there are {a_total} {item_a}, how many {item_b} are there?")
    ans = (
        f"Each part of the ratio corresponds to {a_total} / {r1} = {_ann(f'{a_total}/{r1}', k)} items.\n"
        f"Thus there are {k} * {r2} = {_ann(f'{k}*{r2}', b_total)} {item_b}.\n"
        f"#### {b_total}"
    )
    return q, ans


def t_age(rng):
    name = rng.choice(NAMES)
    other = rng.choice([n for n in NAMES if n != name])
    years = rng.randint(2, 12)
    future_age = rng.randint(years + 15, years + 50)
    now = future_age - years
    diff = rng.randint(1, min(15, now - 1))
    other_now = now - diff
    q = (f"In {years} years, {name} will be {future_age} years old. "
         f"{other} is {diff} years younger than {name}. How old is {other} now?")
    ans = (
        f"{name} is currently {future_age} - {years} = {_ann(f'{future_age}-{years}', now)} years old.\n"
        f"{other} is {diff} years younger, so {other} is {now} - {diff} = {_ann(f'{now}-{diff}', other_now)} years old.\n"
        f"#### {other_now}"
    )
    return q, ans


def t_train_seats(rng):
    cars = rng.randint(3, 12)
    seats = rng.randint(20, 80)
    stations = rng.randint(2, 8)
    board = rng.randint(5, 40)
    capacity = cars * seats
    boarded = stations * board
    if boarded >= capacity:
        return None
    empty = capacity - boarded
    q = (f"A train has {cars} cars, and each car has {seats} seats. "
         f"At each of {stations} stations, {board} passengers board the train. "
         f"There are no other passengers. How many seats are empty after the last station?")
    ans = (
        f"The train has {cars} * {seats} = {_ann(f'{cars}*{seats}', capacity)} seats in total.\n"
        f"The boarding passengers occupy {stations} * {board} = {_ann(f'{stations}*{board}', boarded)} seats.\n"
        f"There are {capacity} - {boarded} = {_ann(f'{capacity}-{boarded}', empty)} empty seats.\n"
        f"#### {empty}"
    )
    return q, ans


def t_reading(rng):
    name = rng.choice(NAMES)
    pages = rng.randint(5, 50)
    days = rng.randint(2, 7)
    weeks = rng.randint(2, 12)
    already = rng.randint(10, 100)
    added = pages * days * weeks
    total = added + already
    q = (f"{name} reads {pages} pages per day for {days} days each week. "
         f"{name} had already read {already} pages before starting this schedule. "
         f"How many pages will {name} have read after {weeks} weeks?")
    weekly = pages * days
    ans = (
        f"Each week {name} reads {pages} * {days} = {_ann(f'{pages}*{days}', weekly)} pages.\n"
        f"In {weeks} weeks {name} reads {weekly} * {weeks} = {_ann(f'{weekly}*{weeks}', added)} pages.\n"
        f"Including the {already} pages already read, the total is {added} + {already} = {_ann(f'{added}+{already}', total)} pages.\n"
        f"#### {total}"
    )
    return q, ans


def t_recipe(rng):
    food = rng.choice(FOODS)
    cups = rng.randint(1, 4)
    ml = rng.choice([120, 150, 180, 200, 240, 250])
    batches = rng.randint(2, 9)
    total = cups * ml * batches
    q = (f"A recipe calls for {cups} cups of milk for one batch of {food}. "
         f"One cup holds {ml} milliliters. How many milliliters of milk are needed to make {batches} batches of {food}?")
    per_batch = cups * ml
    ans = (
        f"One batch needs {cups} * {ml} = {_ann(f'{cups}*{ml}', per_batch)} milliliters.\n"
        f"{batches} batches need {per_batch} * {batches} = {_ann(f'{per_batch}*{batches}', total)} milliliters.\n"
        f"#### {total}"
    )
    return q, ans


def t_savings(rng):
    name = rng.choice(NAMES)
    weekly = rng.randint(5, 40)
    weeks = rng.randint(3, 30)
    total_saved = weekly * weeks
    left = rng.randint(1, min(100, total_saved - 1)) if total_saved > 1 else 0
    if left <= 0:
        return None
    spent = total_saved - left
    item = rng.choice(ITEMS_SINGULAR)
    q = (f"{name} saves ${weekly} each week. After {weeks} weeks, "
         f"{name} buys a {item} for ${spent}. How much money does {name} have left?")
    ans = (
        f"{name} saves {weekly} * {weeks} = {_ann(f'{weekly}*{weeks}', total_saved)} dollars.\n"
        f"After buying the {item}, {name} has {total_saved} - {spent} = {_ann(f'{total_saved}-{spent}', left)} dollars left.\n"
        f"#### {left}"
    )
    return q, ans


def t_average(rng):
    name = rng.choice(NAMES)
    scores = [rng.randint(60, 95) for _ in range(4)]
    target = rng.randint(75, 90)
    needed = target * 5 - sum(scores)
    if needed < 0 or needed > 100:
        return None
    q = (f"{name} scored {scores[0]}, {scores[1]}, {scores[2]}, and {scores[3]} on four tests. "
         f"What score does {name} need on the fifth test to have an average of {target}?")
    total_now = sum(scores)
    needed_total = target * 5
    ans = (
        f"The first four tests add up to {scores[0]} + {scores[1]} + {scores[2]} + {scores[3]} = {_ann('+'.join(map(str, scores)), total_now)}.\n"
        f"To average {target} over five tests, the total must be {target} * 5 = {_ann(f'{target}*5', needed_total)}.\n"
        f"The fifth score must be {needed_total} - {total_now} = {_ann(f'{needed_total}-{total_now}', needed)}.\n"
        f"#### {needed}"
    )
    return q, ans


def t_shelves(rng):
    shelves = rng.randint(3, 12)
    per = rng.randint(10, 40)
    borrowed = rng.randint(5, 40)
    extra_shelves = rng.randint(1, 5)
    extra_per = rng.randint(5, 30)
    initial = shelves * per
    added = extra_shelves * extra_per
    total = initial + added - borrowed
    if total <= 0:
        return None
    q = (f"A library has {shelves} shelves with {per} books on each shelf. "
         f"{borrowed} books are checked out, and {extra_shelves} new shelves are added with {extra_per} books on each. "
         f"How many books are on the shelves now?")
    ans = (
        f"The original shelves hold {shelves} * {per} = {_ann(f'{shelves}*{per}', initial)} books.\n"
        f"The new shelves hold {extra_shelves} * {extra_per} = {_ann(f'{extra_shelves}*{extra_per}', added)} books.\n"
        f"After {borrowed} books are checked out, the shelves hold {initial} + {added} - {borrowed} = {_ann(f'{initial}+{added}-{borrowed}', total)} books.\n"
        f"#### {total}"
    )
    return q, ans


def t_ribbon(rng):
    name = rng.choice(NAMES)
    piece = rng.randint(2, 12)
    pieces = rng.randint(5, 30)
    remainder = rng.randint(1, piece - 1)
    length = piece * pieces + remainder
    q = (f"{name} has a ribbon that is {length} meters long. "
         f"{name} cuts it into pieces that are each {piece} meters long. "
         f"How many full pieces can {name} cut?")
    ans = (
        f"{length} / {piece} = {_ann(f'{length}/{piece}', length // piece)} with a remainder of {length % piece}.\n"
        f"{name} can cut {pieces} full pieces.\n"
        f"#### {pieces}"
    )
    return q, ans


def t_bill_split(rng):
    friends = rng.randint(2, 10)
    tip_pct = rng.choice([10, 15, 20, 25])
    bill = rng.choice([60, 80, 100, 120, 150, 180, 200, 240, 300, 360, 400])
    total_cents = bill * (100 + tip_pct)
    if total_cents % (100 * friends) != 0:
        return None
    total = total_cents // 100
    each = total // friends
    q = (f"A group of {friends} friends shares a ${bill} restaurant bill. "
         f"They leave a {tip_pct}% tip on the original bill and split the total equally. "
         f"How much does each person pay?")
    tip = bill * tip_pct // 100
    ans = (
        f"The tip is {bill} * {tip_pct}% = {_ann(f'{bill}*{tip_pct}/100', tip)} dollars.\n"
        f"The total bill is {bill} + {tip} = {_ann(f'{bill}+{tip}', total)} dollars.\n"
        f"Each person pays {total} / {friends} = {_ann(f'{total}/{friends}', each)} dollars.\n"
        f"#### {each}"
    )
    return q, ans


def t_boxes(rng):
    name = rng.choice(NAMES)
    item = rng.choice(ITEMS_PLURAL)
    per = rng.randint(6, 24)
    full = rng.randint(2, 15)
    extra = rng.randint(1, per - 1)
    total = per * full + extra
    needed = full + 1
    q = (f"{name} has {total} {item}. {name} packs them into boxes that hold {per} {item} each. "
         f"How many boxes are needed to hold all of them?")
    ans = (
        f"{total} / {per} = {_ann(f'{total}/{per}', full)} with a remainder of {extra}.\n"
        f"The {full} full boxes hold {full} * {per} = {_ann(f'{full}*{per}', full * per)} {item}.\n"
        f"The remaining {extra} {item} need one more box, for a total of {full} + 1 = {_ann(f'{full}+1', needed)} boxes.\n"
        f"#### {needed}"
    )
    return q, ans


def t_buses(rng):
    seats = rng.randint(20, 60)
    full = rng.randint(2, 8)
    extra = rng.randint(1, seats - 1)
    students = seats * full + extra
    needed = full + 1
    q = (f"A school is taking {students} students on a field trip. "
         f"Each bus can hold {seats} students. What is the minimum number of buses needed?")
    ans = (
        f"{students} / {seats} = {_ann(f'{students}/{seats}', full)} with a remainder of {extra} students.\n"
        f"The {full} full buses carry {full} * {seats} = {_ann(f'{full}*{seats}', full * seats)} students.\n"
        f"The remaining {extra} students need one more bus, so {full} + 1 = {_ann(f'{full}+1', needed)} buses are needed.\n"
        f"#### {needed}"
    )
    return q, ans


def t_cookies(rng):
    name = rng.choice(NAMES)
    trays = rng.randint(3, 10)
    per_tray = rng.randint(8, 24)
    per_box = rng.randint(4, 12)
    total = trays * per_tray
    boxes = total // per_box
    q = (f"{name} bakes {trays} trays of cookies with {per_tray} cookies on each tray. "
         f"{name} puts {per_box} cookies in each box. How many full boxes can {name} fill?")
    ans = (
        f"{name} bakes {trays} * {per_tray} = {_ann(f'{trays}*{per_tray}', total)} cookies.\n"
        f"Dividing into boxes of {per_box}: {total} / {per_box} = {_ann(f'{total}/{per_box}', boxes)} full boxes.\n"
        f"#### {boxes}"
    )
    return q, ans


def t_geometry(rng):
    length = rng.randint(5, 30)
    width = rng.randint(3, 25)
    if rng.random() < 0.5:
        value = 2 * (length + width)
        q = (f"A rectangular garden is {length} meters long and {width} meters wide. "
             f"What is the perimeter of the garden in meters?")
        ans = (
            f"The perimeter is 2 * ({length} + {width}) = {_ann(f'2*({length}+{width})', value)} meters.\n"
            f"#### {value}"
        )
    else:
        value = length * width
        q = (f"A rectangular garden is {length} meters long and {width} meters wide. "
             f"What is the area of the garden in square meters?")
        ans = (
            f"The area is {length} * {width} = {_ann(f'{length}*{width}', value)} square meters.\n"
            f"#### {value}"
        )
    return q, ans


def t_percent_increase(rng):
    value = rng.choice([20, 40, 50, 60, 80, 100, 120, 200, 250, 300, 400])
    pct = rng.choice([10, 20, 25, 50, 75])
    if value * pct % 100 != 0:
        return None
    added = value * pct // 100
    final = value + added
    q = (f"A club had {value} members last year. This year it has {pct}% more members. "
         f"How many members does the club have this year?")
    ans = (
        f"The increase is {value} * {pct}% = {_ann(f'{value}*{pct}/100', added)} members.\n"
        f"This year the club has {value} + {added} = {_ann(f'{value}+{added}', final)} members.\n"
        f"#### {final}"
    )
    return q, ans


def t_sales_days(rng):
    item = rng.choice(ITEMS_PLURAL)
    monday = rng.randint(20, 80)
    diff1 = rng.randint(5, 30)
    diff2 = rng.randint(3, 20)
    tuesday = monday + diff1
    wednesday = tuesday - diff2
    if wednesday <= 0:
        return None
    total = monday + tuesday + wednesday
    q = (f"A shop sold {monday} {item} on Monday. It sold {diff1} more {item} on Tuesday than on Monday "
         f"and {diff2} fewer {item} on Wednesday than on Tuesday. "
         f"How many {item} did it sell in total over the three days?")
    ans = (
        f"On Tuesday the shop sold {monday} + {diff1} = {_ann(f'{monday}+{diff1}', tuesday)} {item}.\n"
        f"On Wednesday it sold {tuesday} - {diff2} = {_ann(f'{tuesday}-{diff2}', wednesday)} {item}.\n"
        f"The three-day total is {monday} + {tuesday} + {wednesday} = {_ann(f'{monday}+{tuesday}+{wednesday}', total)} {item}.\n"
        f"#### {total}"
    )
    return q, ans


def t_time(rng):
    name = rng.choice(NAMES)
    hours = rng.randint(1, 3)
    minutes = rng.randint(10, 50)
    total = hours * 60 + minutes
    watched = rng.randint(20, total - 10)
    left = total - watched
    q = (f"A film is {hours} hours and {minutes} minutes long. "
         f"{name} has watched {watched} minutes so far. "
         f"How many minutes of the film remain?")
    ans = (
        f"The film is {hours} * 60 + {minutes} = {_ann(f'{hours}*60+{minutes}', total)} minutes long.\n"
        f"The remaining time is {total} - {watched} = {_ann(f'{total}-{watched}', left)} minutes.\n"
        f"#### {left}"
    )
    return q, ans


def t_prize_split(rng):
    friends = rng.randint(3, 9)
    each_win = rng.randint(20, 120)
    total = friends * each_win
    spend = rng.randint(5, each_win - 1)
    left = each_win - spend
    q = (f"{friends} friends win a total of ${total} in a contest and split it equally. "
         f"Each friend then spends ${spend} on lunch. How much money does each friend have left?")
    ans = (
        f"Each friend wins {total} / {friends} = {_ann(f'{total}/{friends}', each_win)} dollars.\n"
        f"After lunch each friend has {each_win} - {spend} = {_ann(f'{each_win}-{spend}', left)} dollars left.\n"
        f"#### {left}"
    )
    return q, ans


def t_garden_plants(rng):
    rows = rng.randint(3, 12)
    per_row = rng.randint(4, 20)
    harvested = rng.randint(5, 40)
    planted = rows * per_row
    remaining = planted - harvested
    if remaining <= 0:
        return None
    item = rng.choice(["tomato plants", "pepper plants", "flowers", "carrots", "lettuce plants"])
    q = (f"A garden has {rows} rows with {per_row} {item} in each row. "
         f"{harvested} {item} are harvested. How many {item} remain?")
    ans = (
        f"The garden has {rows} * {per_row} = {_ann(f'{rows}*{per_row}', planted)} {item}.\n"
        f"After harvesting, {planted} - {harvested} = {_ann(f'{planted}-{harvested}', remaining)} {item} remain.\n"
        f"#### {remaining}"
    )
    return q, ans


TEMPLATES = [
    t_buy_change, t_discount_tax, t_speed_left, t_workers, t_fraction_students,
    t_ratio, t_age, t_train_seats, t_reading, t_recipe, t_savings, t_average,
    t_shelves, t_ribbon, t_bill_split, t_boxes, t_buses, t_cookies,
    t_geometry, t_percent_increase, t_sales_days, t_time, t_prize_split,
    t_garden_plants,
]


def load_base_rows(path):
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        for lineno, line in enumerate(handle, 1):
            text = line.strip()
            if not text:
                continue
            obj = json.loads(text)
            if not isinstance(obj, dict) or "question" not in obj or "answer" not in obj:
                raise ValueError(f"{path}:{lineno} 不是 GSM8K 行（需要 question/answer）")
            rows.append((text, obj["question"]))
    return rows


def build(base_path, total, seed):
    base_rows = load_base_rows(base_path)
    if len(base_rows) > total:
        raise ValueError(f"base 已有 {len(base_rows)} 行，超过目标 {total}")
    seen = {question for _, question in base_rows}
    rng = random.Random(seed)
    synthetic = []
    need = total - len(base_rows)
    attempts = 0
    max_attempts = max(20000, need * 50)
    while len(synthetic) < need and attempts < max_attempts:
        attempts += 1
        template = rng.choice(TEMPLATES)
        sample = template(rng)
        if sample is None:
            continue
        question, answer = sample
        if question in seen:
            continue
        if not answer.rstrip().rsplit("#### ", 1)[-1].strip().lstrip("-").isdigit():
            raise ValueError(f"模板 {template.__name__} 的答案格式不是整数：{answer!r}")
        seen.add(question)
        synthetic.append((question, answer))
    if len(synthetic) < need:
        raise RuntimeError(f"只生成了 {len(synthetic)}/{need} 条唯一合成题（尝试 {attempts} 次）")
    return base_rows, synthetic


def write_pool(out_path, base_rows, synthetic):
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        for raw, _question in base_rows:
            handle.write(raw + "\n")
        for question, answer in synthetic:
            handle.write(json.dumps({"question": question, "answer": answer},
                                    ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, out_path)


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.path.join(here, "GSM8K.jsonl"))
    parser.add_argument("--out", default=os.path.join(here, "GSM8K-10k.jsonl"))
    parser.add_argument("--total", type=int, default=10000)
    parser.add_argument("--seed", type=int, default=20261225)
    args = parser.parse_args(argv)
    base_rows, synthetic = build(args.base, args.total, args.seed)
    write_pool(args.out, base_rows, synthetic)
    print(f"wrote {len(base_rows) + len(synthetic)} rows "
          f"({len(base_rows)} base + {len(synthetic)} synthetic) -> {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
