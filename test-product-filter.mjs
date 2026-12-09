/**
 * Smoke tests for GET /product server-side search & filtering.
 * Run with the server already listening on :5000.
 */
const BASE = "http://localhost:5000";

let failures = 0;

function check(label, condition, detail) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label} -> ${detail}`);
  }
}

async function q(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const entry of value) search.append(key, entry);
    } else {
      search.set(key, String(value));
    }
  }
  const res = await fetch(`${BASE}/product?${search.toString()}`);
  if (!res.ok) throw new Error(`${res.status} for ${search.toString()}`);
  return res.json();
}

const names = (rows) => rows.map((r) => r.name);
const has = (rows, name) => rows.some((r) => r.name === name);

// Baseline: no params must still return everything (backwards compatible).
const all = await q();
check("no params returns all listings", all.length === 32, `got ${all.length}`);
check(
  "response shape unchanged (no __price/__quantity leak)",
  all.every((r) => !("__price" in r) && !("__quantity" in r)),
  "helper fields leaked",
);

// 1. Search by title.
const byTitle = await q({ search: "drill" });
check(
  "search by title matches",
  has(byTitle, "Cordless Drill Set") && byTitle.length >= 1,
  JSON.stringify(names(byTitle)),
);

// 2. Search by category (requirement: title OR category).
const byCat = await q({ search: "electronics" });
check(
  "search by category matches",
  byCat.length > 0 && byCat.every((r) => /electronics/i.test(r.category)),
  JSON.stringify(names(byCat)),
);

// 3. Search is case-insensitive + partial.
const ci = await q({ search: "POWER BANK" });
check("search is case-insensitive", has(ci, "Power Bank"), JSON.stringify(names(ci)));

// 4. Search must not blow up on regex metacharacters.
const meta = await q({ search: "c++ (test) [x]" });
check("regex metacharacters are safe", Array.isArray(meta), typeof meta);

// 5. Category filter (exact, repeated param).
const cat = await q({ category: ["Tools"] });
check(
  "category filter exact match",
  cat.length > 0 && cat.every((r) => r.category === "Tools"),
  JSON.stringify(names(cat)),
);

const catMulti = await q({ category: ["Tools", "Power"] });
check(
  "repeated category params OR together",
  catMulti.length === cat.length + (await q({ category: ["Power"] })).length &&
    catMulti.every((r) => ["Tools", "Power"].includes(r.category)),
  JSON.stringify(names(catMulti)),
);

// Case-insensitive category.
const catCi = await q({ category: "tools" });
check(
  "category filter case-insensitive",
  catCi.length === cat.length,
  `${catCi.length} vs ${cat.length}`,
);

// 6. Availability filter.
const avail = await q({ availability: "available" });
check(
  "availability=available only returns quantity > 0",
  avail.length > 0 && avail.every((r) => Number(r.quantity) > 0),
  `count=${avail.length}`,
);

const unavail = await q({ availability: "unavailable" });
check(
  "availability=unavailable returns quantity <= 0",
  unavail.every((r) => Number(r.quantity) <= 0),
  JSON.stringify(names(unavail)),
);

const allAvail = await q({ availability: "all" });
check(
  "availability=all is a no-op",
  allAvail.length === all.length,
  `${allAvail.length} vs ${all.length}`,
);

// 7. Price range (includes the two string-typed price docs: '814', '115').
const priced = await q({ minPrice: 100, maxPrice: 200 });
check(
  "price range honours bounds",
  priced.every((r) => Number(r.price) >= 100 && Number(r.price) <= 200),
  JSON.stringify(priced.map((r) => r.price)),
);
check(
  "string-typed price '115' is inside 100..200",
  has(priced, "Xaviera Nash"),
  JSON.stringify(names(priced)),
);

// 8. Status: approved must hide pending/rejected but keep unstatused docs.
const approved = await q({ status: "approved" });
check(
  "status=approved hides pending/rejected",
  approved.length === 29 &&
    !approved.some((r) => /^(pending|rejected)$/i.test(r.status ?? "")),
  `count=${approved.length}`,
);
check(
  "status=approved keeps listings with no status",
  has(approved, "Wireless Mouse"),
  "missing-status doc dropped",
);

const pending = await q({ status: "pending" });
check(
  "status=pending matches literally",
  pending.length === 2 && pending.every((r) => /pending/i.test(r.status)),
  JSON.stringify(names(pending)),
);

// 9. Sorting.
const asc = await q({ sort: "price_asc" });
const ascPrices = asc.map((r) => Number(r.price));
check(
  "sort=price_asc ascending",
  ascPrices.every((v, i) => i === 0 || ascPrices[i - 1] <= v),
  JSON.stringify(ascPrices),
);
check(
  "sort=price_asc coerces string price '814' to 814 (sits between 450 and 850)",
  (() => {
    const idx = names(asc).indexOf("Ronan Fletcher");
    const before = Number(asc[idx - 1]?.price);
    const after = Number(asc[idx + 1]?.price);
    return idx > 0 && before <= 814 && 814 <= after;
  })(),
  JSON.stringify(names(asc).slice(-4)),
);

const desc = await q({ sort: "price_desc" });
const descPrices = desc.map((r) => Number(r.price));
check(
  "sort=price_desc descending",
  descPrices.every((v, i) => i === 0 || descPrices[i - 1] >= v),
  JSON.stringify(descPrices),
);

const recent = await q({ sort: "recent" });
check("sort=recent returns full set", recent.length === all.length, `${recent.length}`);

const bogusSort = await q({ sort: "nope" });
check("unknown sort is ignored gracefully", bogusSort.length === all.length, `${bogusSort.length}`);

// 10. Combined: exactly what the All Equipment page sends together.
const combined = await q({
  search: "e",
  category: ["Electronics", "Computers"],
  availability: "available",
  minPrice: 40,
  maxPrice: 900,
  sort: "price_asc",
  status: "approved",
});
check(
  "combined search+category+availability+price+sort+status",
  combined.length > 0 &&
    combined.every(
      (r) =>
        ["Electronics", "Computers"].includes(r.category) &&
        Number(r.quantity) > 0 &&
        Number(r.price) >= 40 &&
        Number(r.price) <= 900 &&
        !/^(pending|rejected)$/i.test(r.status ?? ""),
    ),
  JSON.stringify(combined.map((r) => `${r.name}:${r.price}`)),
);
const cPrices = combined.map((r) => Number(r.price));
check(
  "combined result is sorted ascending",
  cPrices.every((v, i) => i === 0 || cPrices[i - 1] <= v),
  JSON.stringify(cPrices),
);

// 11. Location param still works (client sends it).
const loc = await q({ location: "ny" });
check(
  "location substring filter",
  loc.length > 0 && loc.every((r) => /ny/i.test(r.location ?? "")),
  JSON.stringify(loc.map((r) => r.location)),
);

// 12. Backwards compat: plain array response for other callers.
check("response is a plain array", Array.isArray(all), typeof all);

console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
