#!/usr/bin/env python3
"""Writes cloud/booking/places/: the states, districts and taluks clinics are listed under.

Names and codes come from the Government of India's Local Government Directory (LGD),
read through its public lookup. PIN codes are matched to them with the India Post list
published by GeoNames (CC BY 4.0, https://www.geonames.org); a PIN whose area is unclear
gets only its district, or nothing. Run by hand when districts change:

    python3 cloud/booking/scripts/places.py
"""
import collections
import difflib
import io
import json
import pathlib
import re
import subprocess
import tempfile
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor

LGD = 'https://lgdirectory.gov.in'
PAGE = 'globalviewSubDistrictforcitizen.do'
GEONAMES = 'https://download.geonames.org/export/zip/IN.zip'
ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'places'
# The booking app on the clinic's computer offers the same list.
DESKTOP = ROOT.parent.parent / 'desktop' / 'src' / 'shared' / 'places.json'

# LGD's state codes (the census numbering). 25 and 26 are the merged union territories' old codes.
STATES = {
    1: 'Jammu and Kashmir', 2: 'Himachal Pradesh', 3: 'Punjab', 4: 'Chandigarh', 5: 'Uttarakhand', 6: 'Haryana',
    7: 'Delhi', 8: 'Rajasthan', 9: 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim', 12: 'Arunachal Pradesh',
    13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura', 17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal',
    20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh', 24: 'Gujarat', 27: 'Maharashtra',
    28: 'Andhra Pradesh', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu',
    34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Ladakh',
    38: 'Dadra and Nagar Haveli and Daman and Diu'
}
# GeoNames state names that differ from LGD's.
STATE_ALIASES = {'pondicherry': 34, 'jammukashmir': 1, 'andamannicobarislands': 35}


def curl(*args):
    return subprocess.run(['curl', '-sS', '-m', '40', *args], capture_output=True, check=True).stdout


def lookup(jar, service, method, code, code_key, name_key):
    body = (f'callCount=1\nnextReverseAjaxIndex=0\nc0-scriptName={service}\nc0-methodName={method}\nc0-id=0\n'
            f'c0-param0=number:{code}\nbatchId=0\ninstanceId=0\npage=%2F{PAGE}\nscriptSessionId=\n')
    for attempt in range(4):
        text = curl('-b', jar, '-H', 'content-type: text/plain', '--data-binary', body,
                    f'{LGD}/dwr/call/plaincall/{service}.{method}.dwr').decode('utf-8')
        if 'handleCallback' in text:
            rows = []
            for obj in re.findall(r'\{[^{}]*\}', text):
                found = re.search(code_key + r':(\d+),' + name_key + r':"((?:[^"\\]|\\.)*)"', obj)
                if found:
                    name = json.loads('"' + found[2] + '"')
                    rows.append((int(found[1]), ' '.join(name.split())))
            return rows
        time.sleep(1 + attempt)
    raise SystemExit(f'LGD did not answer {method}({code})')


def key(name):
    return re.sub(r'[^a-z]', '', name.lower().replace('&', 'and'))


def closest(name, among, cutoff=0.86):
    """The entry of `among` ({key: value}) that `name` means, or None."""
    wanted = key(name)
    if wanted in among:
        return among[wanted]
    close = difflib.get_close_matches(wanted, among, n=1, cutoff=cutoff)
    return among[close[0]] if close else None


def pins_from(rows, tree):
    states = {key(name): code for code, name in STATES.items()} | STATE_ALIASES
    districts, taluks, in_state = {}, {}, collections.defaultdict(dict)
    for state, _, district_list in tree:
        districts[state] = {key(n): d for d, n, _ in district_list}
        for district, _, taluk_list in district_list:
            taluks[district] = {key(n): t for t, n in taluk_list}
            for taluk, name in taluk_list:
                # A name used by two districts says nothing about which one.
                in_state[state][key(name)] = None if key(name) in in_state[state] else (district, taluk)
    seen = collections.defaultdict(list)
    for row in rows:
        pin, state_name, district_name, taluk_name = row[1], row[3], row[5], row[7]
        state = closest(state_name, states)
        if state is None or state not in districts:
            continue
        district = closest(district_name, districts[state])
        taluk = closest(taluk_name, taluks[district], 0.9) if district and taluk_name != 'NA' else None
        if taluk is None and taluk_name != 'NA':
            # A newer district carved out of the one listed: the taluk says which.
            moved = in_state[state].get(key(taluk_name))
            if moved:
                district, taluk = moved
        if district:
            seen[pin].append((district, taluk))
    pins = {}
    for pin, areas in seen.items():
        district, votes = collections.Counter(d for d, _ in areas).most_common(1)[0]
        if votes * 3 < len(areas) * 2:
            continue
        inside = collections.Counter(t for d, t in areas if d == district and t)
        taluk, agree = inside.most_common(1)[0] if inside else (None, 0)
        pins[pin] = [district, taluk] if agree * 3 >= votes * 2 else [district]
    return pins


def main():
    with tempfile.TemporaryDirectory() as tmp:
        jar = f'{tmp}/cookies'
        curl('-c', jar, '-o', f'{tmp}/page.html', f'{LGD}/{PAGE}')
        with ThreadPoolExecutor(4) as pool:
            districts = dict(zip(STATES, pool.map(
                lambda s: lookup(jar, 'lgdDwrDistrictService', 'getDistrictList', s, 'districtCode', 'districtNameEnglish'), STATES)))
            every = [d for found in districts.values() for d, _ in found]
            taluks = dict(zip(every, pool.map(
                lambda d: lookup(jar, 'lgdDwrSubDistrictService', 'getSubDistrictList', d, 'subdistrictCode', 'subdistrictNameEnglish'), every)))
    by_name = lambda pairs: sorted(pairs, key=lambda p: p[1].lower())
    tree = [[state, STATES[state], [[d, n, [list(t) for t in by_name(taluks[d])]] for d, n in by_name(districts[state])]]
            for state in sorted(STATES, key=lambda s: STATES[s]) if districts[state]]
    with zipfile.ZipFile(io.BytesIO(curl(GEONAMES))) as z:
        rows = [line.split('\t') for line in z.read('IN.txt').decode('utf-8').splitlines()]
    pins = pins_from(rows, tree)
    OUT.mkdir(exist_ok=True)
    compact = lambda value: json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n'
    (OUT / 'places.json').write_text(compact(tree), encoding='utf-8')
    DESKTOP.write_text(compact(tree), encoding='utf-8')
    for digit in '12345678':
        (OUT / f'pins-{digit}.json').write_text(compact({p: a for p, a in sorted(pins.items()) if p[0] == digit}), encoding='utf-8')
    total = len({r[1] for r in rows})
    print(f'{len(tree)} states, {len(every)} districts, {sum(map(len, taluks.values()))} taluks; '
          f'{len(pins)} of {total} PINs matched, {sum(len(a) == 2 for a in pins.values())} down to the taluk')


if __name__ == '__main__':
    main()
