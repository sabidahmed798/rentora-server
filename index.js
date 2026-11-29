import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config'

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(express.json())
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

app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
