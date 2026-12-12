import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config'
import Stripe from "stripe";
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

app.get("/", (req, res) => {
    res.send("rentora server is running");
});

app.get("/users", async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result);
})

//product related apis 

app.get('/product', async (req, res) =>{
  const cursor = products.find()
  const result = await cursor.toArray();
  res.send(result);
})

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


app.post("/product", (req, res) => {
  const product = req.body;
  products.insertOne(product)
    .then((result) => {
      res.status(201).send(result);
    })
    .catch((err) => {
      console.error("Failed to insert product:", err);
      res.status(500).json({ error: "Failed to create product" });
    });
})

app.delete('/product/:id', async (req, res) => {
  const id = req.params.id;
  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
  try {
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

//booking related apis
// A booking is written first as `unpaid`, then flipped to `paid` by the
// client's /success page once Stripe reports the checkout as paid.

const rentalStatuses = ["pending", "confirmed", "completed", "cancelled"];
const paymentStatuses = ["unpaid", "paid"];

app.post("/rental", async (req, res) => {
  const rental = req.body ?? {};
  const now = new Date().toISOString();

  // Spread last so a client cannot overwrite the defaults we own, but also
  // cannot lose the fields it does send (they are stored verbatim).
  const doc = {
    status: "pending",
    paymentStatus: "unpaid",
    ...rental,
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

app.get("/rental", async (req, res) => {
  try {
    const result = await rentals.find().sort({ createdAt: -1, _id: -1 }).toArray();
    res.send(result);
  } catch (err) {
    console.error("Failed to load rentals:", err);
    res.status(500).json({ error: "Failed to load bookings" });
  }
});

app.patch("/rental/:id", async (req, res) => {
  const id = req.params.id;
  // _id is stored as an ObjectId; passing the raw string never matches.
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };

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

  try {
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
app.post("/payments/checkout-verify", async (req, res) => {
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
userId: metadata.userId,
payment_date: new Date(),
payment_intent,
};

const result = await paymentCollection.insertOne(payment);
// Update the user table
const query = {
_id: new ObjectId(metadata.userId),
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
