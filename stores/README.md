# Store packs — one file = one whole store

A pack is the store's info + products in one JSON file. The server loads it at
boot when the `STORE_PACK` environment variable is set on Render.

**Why it exists**
- The free Render server forgets its database when it sleeps (15 min idle).
  A pack lives in the code, so your store setup is never lost.
- One pack per lead = one custom demo per lead (their products, their
  prices, their country), switched with one setting.

## Make a demo for a new lead (10 minutes)

1. Copy `demo-dz.json` to `<lead-name>.json` (lowercase letters, digits, `-`).
2. Change `storeInfo`: the shop's name, `country` (DZ, IQ, MA, SA, EG…),
   delivery and payment in their words.
3. Change `products`: 3–5 real products from their posts with their real prices.
   - `name_ar` / `name_fr` / `name_en`: the agent uses the customer's language.
   - `sizes` can be ages for kids (`["2Y","4Y","6Y"]`) or `[]` for no size.
   - `keywords`: the words customers use for this product (dialect too).
4. On Render → Environment, set `STORE_PACK=<lead-name>` and save. The
   server restarts with that store.
5. Test it from your own Instagram, then record the video.

## Save what you edited in the dashboard

Dashboard → Products → **Download setup** gives you `store-pack.json`.
Put it in this folder with a name and set `STORE_PACK` to that name.

## Fields

| Field | Required | Example |
|---|---|---|
| `storeInfo.name` | yes | `"Lumière Boutique"` |
| `storeInfo.country` | yes | `"DZ"` |
| `storeInfo.currency` | no (country's) | `"DZD"` |
| `storeInfo.delivery` / `payment` / `returns` / `hours` / `about` | no | free text |
| `products[].id` | yes | `"abaya-noire"` |
| `products[].name_en` | yes | `"Black Abaya"` |
| `products[].price` / `currency` | yes | `6500` / `"DZD"` |
| `products[].sizes` / `stock` | no | `["M","L"]` / `{"M":3}` |
