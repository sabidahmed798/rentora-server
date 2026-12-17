import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config'
import Stripe from "stripe";
import { createRemoteJWKSet, jwtVerify } from "jose";
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
// 10mb so product images sent as base64 data URLs fit in the body.
app.use(express.json({ limit: "10mb" }))
app.use(cors());


const client = new MongoClient(`mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASSWORD}@cluster0.hrwcayv.mongodb.net/`);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();
const db = connectedClient.db("rentora");
const users = db.collection("user");
const products = db.collection("product");
const rentals = db.collection("rental");
const paymentCollection = db.collection("payment");


//jwt middleware
// Verifies the Bearer JWT issued by better-auth's official JWT plugin.
// Trusted signing keys come only from the app's JWKS endpoint
// (GET <CLIENT_URL>/api/auth/jwks) — jose's jwtVerify checks the
// signature, expiry and claims, so nothing sent by the client is trusted.

const jwks = createRemoteJWKSet(
  new URL(`${process.env.CLIENT_URL}/api/auth/jwks`),
);

const verifyToken = async (req, res, next) => {
  // Missing header, missing token or a non-Bearer scheme → 401.
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");

  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return res.status(401).send({ msg: "Unauthorized!" });
  }

  try {
    const { payload } = await jwtVerify(token, jwks);

    // Verified identity — `sub` (and `id`) is the user id, plus the
    // claims better-auth signed (name, email, role, ...).
    req.user = payload;

    return next();
  } catch (error) {
    // Invalid, expired or incorrectly signed — reject with 401.
    console.error(
      "[verifyToken] rejected token:",
      error?.code ?? error?.message ?? error,
    );
    return res.status(401).send({ msg: "Invalid or expired token" });
  }
};

//jwt middleware end

// ---- authorization helpers (run after verifyToken) ----
// Identity and role always come from the verified JWT (`req.user`), never
// from the request body, query or any client-supplied field.

// Role gate: 403 when the verified role is not allowed.
const requireRole = (...roles) => (req, res, next) => {
  const role = req.user?.role ?? "customer";
  if (!roles.includes(role)) {
    return res.status(403).send({ msg: "Forbidden: insufficient role" });
  }
  
  return next();
};

const normalizedEmail = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

// Listing ownership: the product must record this account as its owner.
// Legacy documents (created before ownership was tracked) record no owner
// and match nobody — only an admin can modify those.
const isListingOwner = (owner, user) => {
  if (!owner || typeof owner !== "object") return false;
  const ownerId = typeof owner.id === "string" ? owner.id.trim() : "";
  const ownerEmail = normalizedEmail(owner.email);
  const sub = typeof user?.sub === "string" ? user.sub : "";
  const email = normalizedEmail(user?.email);
  return (sub !== "" && ownerId === sub) || (email !== "" && ownerEmail === email);
};

// Booking ownership: the renter identity stored on the booking must match
// the verified caller (matched by user id, with email as legacy fallback).
const isRenter = (rental, user) => {
  const sub = typeof user?.sub === "string" ? user.sub : "";
  const email = normalizedEmail(user?.email);
  const renterId = typeof rental?.userId === "string" ? rental.userId.trim() : "";
  return (
    (sub !== "" && renterId === sub) ||
    (email !== "" && normalizedEmail(rental?.email) === email)
  );
};

// A booking belongs to an account's listings when the booking records the
// owner, or its product is a listing this account owns.
const ownsBookingListing = async (rental, user) => {
  const sub = typeof user?.sub === "string" ? user.sub : "";
  const email = normalizedEmail(user?.email);
  const ownerId = typeof rental?.ownerId === "string" ? rental.ownerId.trim() : "";
  if ((sub !== "" && ownerId === sub) || (email !== "" && normalizedEmail(rental?.ownerEmail) === email)) {
    return true;
  }
  const productId = typeof rental?.productId === "string" ? rental.productId.trim() : "";
  if (!productId) return false;
  const query = ObjectId.isValid(productId) ? { _id: new ObjectId(productId) } : { _id: productId };
  const product = await products.findOne(query, { projection: { owner: 1 } });
  return isListingOwner(product?.owner, user);
};

// ---- end authorization helpers ----


app.get("/", (req, res) => {
    res.send("rentora server is running");
});

// Admin panel: every registered account, newest signup first. The password
// hash is projected out — the users table only needs identity, role and
// signup date, and there is no reason to ship hashes to the browser.
app.get("/users", verifyToken, requireRole("admin"), async (req, res) => {
  try {
    const result = await users
      .find({}, { projection: { hashedPassword: 0 } })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();
    res.send(result);
  } catch (err) {
    console.error("Failed to load users:", err);
    res.status(500).json({ error: "Failed to load users" });
  }
});

// Admin: promote or demote an account. better-auth stores `role` on the user
// document; accounts written before that field existed simply have no `role`
// and read as "customer" on the client until this write gives them one.
const userRoles = ["customer", "owner", "admin"];

app.patch("/users/:id/role", verifyToken, requireRole("admin"), async (req, res) => {
  const id = req.params.id;
  const role = req.body?.role;

  if (!userRoles.includes(role)) {
    return res.status(400).json({ error: "Role must be customer, owner or admin" });
  }

  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };

  try {
    const result = await users.updateOne(query, { $set: { role } });

    if (result.matchedCount === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    res.send(result);
  } catch (err) {
    console.error("Failed to update user role:", err);
    res.status(500).json({ error: "Failed to update user role" });
  }
});

//product related apis 

// GET /product — public catalog with server-side search/filter/sort.
// Contract lives in test-product-filter.mjs (search matches name OR
// category case-insensitively, repeated category/rentType params OR
// together, price bounds coerce strings, status=approved hides
// pending/rejected but keeps unstatused docs, plain array response).
app.get('/product', async (req, res) => {
  try {
    const q = req.query;

    // Query params arrive as string | string[]; normalise to a lowercased list.
    const asList = (value) =>
      (Array.isArray(value) ? value : value === undefined ? [] : [value])
        .map((entry) => String(entry).trim().toLowerCase())
        .filter(Boolean);

    const search =
      typeof q.search === "string" ? q.search.trim().toLowerCase() : "";
    const location =
      typeof q.location === "string" ? q.location.trim().toLowerCase() : "";
    const categories = asList(q.category);
    const rentTypes = asList(q.rentType);

    // Numeric bounds; anything unparseable is treated as "no bound".
    const bound = (value) => {
      if (value === undefined || value === "") return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const minPrice = bound(q.minPrice);
    const maxPrice = bound(q.maxPrice);

    const availability =
      typeof q.availability === "string" ? q.availability.toLowerCase() : "";
    const status = typeof q.status === "string" ? q.status.trim().toLowerCase() : "";
    const sort = typeof q.sort === "string" ? q.sort : "";

    const docs = await products.find().toArray();

    const result = docs.filter((doc) => {
      // Free text: name OR category (never a regex — user input is raw).
      if (search) {
        const name = String(doc.name ?? "").toLowerCase();
        const category = String(doc.category ?? "").toLowerCase();
        if (!name.includes(search) && !category.includes(search)) return false;
      }

      if (location && !String(doc.location ?? "").toLowerCase().includes(location)) {
        return false;
      }

      if (
        categories.length > 0 &&
        !categories.includes(String(doc.category ?? "").toLowerCase())
      ) {
        return false;
      }

      if (
        rentTypes.length > 0 &&
        !rentTypes.includes(String(doc.rentType ?? "").toLowerCase())
      ) {
        return false;
      }

      const price = Number(doc.price);
      if (minPrice !== null && (!Number.isFinite(price) || price < minPrice)) {
        return false;
      }
      if (maxPrice !== null && (!Number.isFinite(price) || price > maxPrice)) {
        return false;
      }

      if (availability === "available" && !(Number(doc.quantity) > 0)) {
        return false;
      }
      if (availability === "unavailable") {
        const quantity = Number(doc.quantity);
        if (!Number.isFinite(quantity) || quantity > 0) return false;
      }

      if (status === "approved") {
        // Hide pending/rejected, keep listings that never got a status.
        if (/^(pending|rejected)$/i.test(doc.status ?? "")) return false;
      } else if (status) {
        if (String(doc.status ?? "").toLowerCase() !== status) return false;
      }

      return true;
    });

    if (sort === "price_asc" || sort === "price_desc") {
      const dir = sort === "price_asc" ? 1 : -1;
      // Number() so string-typed prices ('814') sort numerically.
      const valueOf = (doc) => {
        const parsed = Number(doc.price);
        return Number.isFinite(parsed) ? parsed : 0;
      };
      result.sort((a, b) => (valueOf(a) - valueOf(b)) * dir);
    } else if (sort === "recent") {
      // Unknown sort values are ignored (backwards compatible).
      const timeOf = (doc) => Date.parse(doc.createdAt ?? "") || 0;
      result.sort((a, b) => timeOf(b) - timeOf(a) || String(b._id).localeCompare(String(a._id)));
    }

    res.send(result);
  } catch (err) {
    console.error("Failed to load products:", err);
    res.status(500).json({ error: "Failed to load products" });
  }
})

// Single listing for the detail page. Public read; 404 when unknown.
app.get("/product/:id", async (req, res) => {
  const id = req.params.id;
  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };

  try {
    const product = await products.findOne(query);
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }
    res.send(product);
  } catch (err) {
    console.error("Failed to load product:", err);
    res.status(500).json({ error: "Failed to load product" });
  }
});

// Featured listings for the homepage: approved (not pending/rejected) and
// ready to book (quantity > 0), newest first.
app.get("/featured-equipment", async (req, res) => {
  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 24)
    : 6;

  try {
    // Sorted newest first; the newest 500 cover a homepage section easily.
    const docs = await products
      .find()
      .sort({ createdAt: -1, _id: -1 })
      .limit(500)
      .toArray();

    const featured = docs
      // Same rule as GET /product?status=approved (see test-product-filter.mjs):
      // hide pending/rejected, keep listings that never got a status.
      .filter((doc) => !/^(pending|rejected)$/i.test(doc.status ?? ""))
      // Same rule as the client: Number() so string quantities still count.
      .filter((doc) => Number(doc.quantity) > 0)
      .slice(0, limit);

    res.send(featured);
  } catch (err) {
    console.error("Failed to load featured equipment:", err);
    res.status(500).json({ error: "Failed to load featured equipment" });
  }
});


// Owner creates a listing. Ownership is stamped from the verified JWT
// (spread first, so a client-sent `owner` can never win).
app.post("/product", verifyToken, requireRole("owner", "admin"), (req, res) => {
  const product = {
    ...(req.body ?? {}),
    owner: {
      id: req.user.sub,
      email: req.user.email ?? "",
      name: req.user.name ?? "",
    },
  };
  products.insertOne(product)
    .then((result) => {
      res.status(201).send(result);
    })
    .catch((err) => {
      console.error("Failed to insert product:", err);
      res.status(500).json({ error: "Failed to create product" });
    });
})

app.delete('/product/:id', verifyToken, requireRole("owner", "admin"), async (req, res) => {
  const id = req.params.id;
  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
  try {
    const product = await products.findOne(query);
    if (!product) {
      return res.status(404).json({ error: "Product not found" });
    }

    // Owner may only delete their own listing; admin may delete any.
    // Legacy ownerless listings are admin-only (ownership is unverifiable).
    const role = req.user.role ?? "customer";
    if (role !== "admin" && !isListingOwner(product.owner, req.user)) {
      return res.status(403).send({ msg: "Forbidden: not the listing owner" });
    }

    const result = await products.deleteOne(query);
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Product not found" });
    }
    res.send(result);
  } catch (err) {
    console.error("Failed to delete product:", err);
    res.status(500).json({ error: "Failed to delete product" });
  }
})

// Admin: edit a listing's details and/or flip its moderation status.
// Only these keys are ever written — anything else in the body is ignored,
// so a caller can't smuggle fields (owner, images, rating) through this route.
const productStringFields = [
  "name",
  "category",
  "brand",
  "model",
  "condition",
  "rentType",
  "location",
  "description",
  "terms",
];
const productNumberFields = ["price", "quantity"];
const productStatuses = ["pending", "approved", "rejected"];

app.patch("/product/:id", verifyToken, requireRole("owner", "admin"), async (req, res) => {
  const id = req.params.id;
  const body = req.body ?? {};
  const $set = {};

  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };

  // Authorization before any write: an owner may only edit their own
  // listing, an admin may edit any; legacy ownerless listings are
  // admin-only (ownership cannot be verified for them).
  try {
    const existing = await products.findOne(query, { projection: { owner: 1 } });
    if (!existing) {
      return res.status(404).json({ error: "Product not found" });
    }
    const role = req.user.role ?? "customer";
    if (role !== "admin" && !isListingOwner(existing.owner, req.user)) {
      return res.status(403).send({ msg: "Forbidden: not the listing owner" });
    }
  } catch (err) {
    console.error("Failed to authorize product update:", err);
    return res.status(500).json({ error: "Failed to update product" });
  }

  for (const field of productStringFields) {
    if (typeof body[field] !== "string") continue;
    const value = body[field].trim();
    // name and category are the listing's identity — an empty one would
    // render as a blank row everywhere, so reject rather than store it.
    if (!value && (field === "name" || field === "category")) {
      return res.status(400).json({ error: `${field} cannot be empty` });
    }
    if (value) $set[field] = value;
  }

  for (const field of productNumberFields) {
    if (body[field] === undefined || body[field] === null) continue;
    const value = Number(body[field]);
    if (!Number.isFinite(value) || value < 0) {
      return res.status(400).json({ error: `${field} must be a positive number` });
    }
    $set[field] = value;
  }

  if (body.status !== undefined) {
    if (!productStatuses.includes(String(body.status).toLowerCase())) {
      return res.status(400).json({ error: "Status must be pending, approved or rejected" });
    }
    $set.status = String(body.status).toLowerCase();
  }

  if (Object.keys($set).length === 0) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  try {
    const result = await products.updateOne(query, { $set });

    if (result.matchedCount === 0) {
      return res.status(404).json({ error: "Product not found" });
    }

    res.send(result);
  } catch (err) {
    console.error("Failed to update product:", err);
    res.status(500).json({ error: "Failed to update product" });
  }
});

//booking related apis
// A booking is written first as `unpaid`, then flipped to `paid` by the
// client's /success page once Stripe reports the checkout as paid.

const rentalStatuses = ["pending", "confirmed", "completed", "cancelled"];
const paymentStatuses = ["unpaid", "paid"];

app.post("/rental", verifyToken, requireRole("customer", "admin"), async (req, res) => {
  const rental = req.body ?? {};
  const now = new Date().toISOString();

  // Spread last so a client cannot overwrite the defaults we own, but also
  // cannot lose the fields it does send (they are stored verbatim).
  // Renter identity comes from the verified JWT — never from the client.
  const doc = {
    status: "pending",
    paymentStatus: "unpaid",
    ...rental,
    userId: req.user.sub,
    email: req.user.email ?? "",
    customerName: req.user.name ?? "",
    createdAt: now,
    updatedAt: now,
  };

  try {
    const result = await rentals.insertOne(doc);
    res.status(201).send({ _id: result.insertedId, ...doc });
  } catch (err) {
    console.error("Failed to insert rental:", err);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

app.get("/rental", verifyToken, async (req, res) => {
  try {
    const all = await rentals.find().sort({ createdAt: -1, _id: -1 }).toArray();

    // Admin sees everything; everyone else sees their own bookings plus
    // bookings made on the listings they own (scope from the verified JWT).
    const role = req.user.role ?? "customer";
    if (role === "admin") {
      return res.send(all);
    }

    // Listings this account owns (legacy ownerless listings match nobody).
    const ownedProductIds = new Set();
    const ownedProducts = await products
      .find({}, { projection: { owner: 1 } })
      .toArray();
    for (const product of ownedProducts) {
      if (isListingOwner(product.owner, req.user)) {
        ownedProductIds.add(String(product._id));
      }
    }

    const scoped = [];
    for (const rental of all) {
      if (isRenter(rental, req.user)) {
        scoped.push(rental); // own bookings
        continue;
      }
      const productId =
        typeof rental.productId === "string" ? rental.productId.trim() : "";
      if (productId && ownedProductIds.has(productId)) {
        scoped.push(rental); // bookings on this account's listings
        continue;
      }
      const ownerId =
        typeof rental.ownerId === "string" ? rental.ownerId.trim() : "";
      const sub = typeof req.user.sub === "string" ? req.user.sub : "";
      if (sub !== "" && ownerId === sub) {
        scoped.push(rental); // booking records this account as owner
      }
    }

    res.send(scoped);
  } catch (err) {
    console.error("Failed to load rentals:", err);
    res.status(500).json({ error: "Failed to load bookings" });
  }
});

app.patch("/rental/:id", verifyToken, async (req, res) => {
  const id = req.params.id;
  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };

  try {
    // Authorization before any write: the renter may update their own
    // booking, the listing's owner may update bookings on their listing,
    // an admin may update any.
    const existing = await rentals.findOne(query);
    if (!existing) {
      return res.status(404).json({ error: "Booking not found" });
    }
    const role = req.user.role ?? "customer";
    const allowed =
      role === "admin" ||
      isRenter(existing, req.user) ||
      (role === "owner" && (await ownsBookingListing(existing, req.user)));
    if (!allowed) {
      return res.status(403).send({ msg: "Forbidden: not your booking" });
    }

    // Only the lifecycle fields are updatable — everything else is a snapshot
    // of the listing taken when the booking was made.
    const updates = {};
    if (rentalStatuses.includes(req.body?.status)) updates.status = req.body.status;
    if (paymentStatuses.includes(req.body?.paymentStatus)) {
      updates.paymentStatus = req.body.paymentStatus;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "Nothing to update" });
    }

    const result = await rentals.updateOne(query, {
      $set: { ...updates, updatedAt: new Date().toISOString() },
    });

    if (result.matchedCount === 0) {
      return res.status(404).json({ error: "Booking not found" });
    }

    res.send(result);
  } catch (err) {
    console.error("Failed to update rental:", err);
    res.status(500).json({ error: "Failed to update booking" });
  }
});

// Payments Related APIs
app.post("/payments/checkout-verify", verifyToken, async (req, res) => {
const { sessionId } = req.body;
if (!sessionId) {
return res.send({
success: false,
message: "Session ID is required",
});
}
const {
status,
payment_status,
customer_email,
metadata,
payment_intent,
} = await stripe.checkout.sessions.retrieve(sessionId);
// Payment ownership: the booking this session pays for must belong to the
// verified caller (from the JWT — never from client-supplied fields).
// Admin may verify any payment.
const rentalId = typeof metadata?.rentalId === "string" ? metadata.rentalId.trim() : "";
const rental = rentalId
  ? await rentals.findOne(
      ObjectId.isValid(rentalId) ? { _id: new ObjectId(rentalId) } : { _id: rentalId },
    )
  : null;
const role = req.user.role ?? "customer";
if (!rental || !(role === "admin" || isRenter(rental, req.user))) {
  return res.status(403).send({
    success: false,
    message: "Forbidden: payment does not belong to this account",
  });
}
// 1. Check if this is a used session
// 2. Check if the session ID belongs to the currently logged-in user
// 3. Insert sessionId into the payment Collection
// 4. Update user information as a premium user
if (status === "complete" && payment_status === "paid") {
const sessionQuery = { sessionId };
const existingPayment = await paymentCollection.findOne(sessionQuery);
if (existingPayment) {
return res.send({
success: false,
message: "Payment already verified",
});
}
const payment = {
sessionId,
status,
payment_status,
customer_email,
userId: req.user.sub,
payment_date: new Date(),
payment_intent,
};

const result = await paymentCollection.insertOne(payment);
// Update the user table — the verified payer from the JWT.
const query = {
_id: ObjectId.isValid(req.user.sub) ? new ObjectId(req.user.sub) : req.user.sub,
};
console.log("Updating user to premium:", query);
const updatedDoc = {
$set: {
premium: true,
},
};
const updateResult = await users.updateOne(query, updatedDoc);
res.send({
success: true,
result,
updateResult,
});
return;
}
res.send({
success: false,
message: "Payment verification failed",
});
});
//payment related apis end

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});

export default app;
