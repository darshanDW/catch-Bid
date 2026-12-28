require('dotenv').config(); // must run before modules that read env variables

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const multer = require('multer');
const mongoose = require('mongoose');
const { ObjectId } = require('mongodb');

require('./db');
const Items = require('./models/items');
const Users = require('./models/users');
const Bids = require('./models/bids');
const cloudinary = require('./utili/cloudinary');
const userroutes = require('./routes/userroutes');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use('/User', userroutes);
app.use('/uploads', express.static('uploads'));

const storage = multer.diskStorage({
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage });

const isValidId = (id) => typeof id === 'string' && ObjectId.isValid(id);

app.post('/uploads', upload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const { user_id, end_date, itemname, starting_price } = req.body;

        if (!isValidId(user_id)) {
            console.error('Invalid user_id received:', JSON.stringify(user_id));
            return res.status(400).json({ success: false, message: 'Invalid user_id' });
        }

        const { secure_url } = await cloudinary.uploader.upload(req.file.path);

        const response = await new Items({
            user_id: new ObjectId(user_id),
            itemname,
            starting_price,
            end_date,
            itemimage: secure_url
        }).save();

        res.status(200).json({ response });
    } catch (err) {
        console.error(err);
        res.status(500).json({ msg: 'internal problem' });
    } finally {
        // remove the temporary file
        if (req.file) fs.unlink(req.file.path, () => {});
    }
});

const server = app.listen(PORT, () => console.log(PORT));

const io = require('socket.io')(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
});

io.on('connection', (socket) => {
    console.log('New client connected');

    socket.on('join_room', (data) => {
        const item_id = data?.item_id;
        if (!isValidId(item_id)) {
            socket.emit('error', { message: 'Invalid item_id' });
            return;
        }
        console.log('User joined room:', item_id);
        socket.join(item_id);
        socket.send('Connected to room');
    });

    socket.on('bid', async (data) => {
        let session;
        try {
            const { user_id, item_id, amount } =
                typeof data === 'string' ? JSON.parse(data) : data;
            const bidAmount = Number(amount);

            if (!isValidId(user_id) || !isValidId(item_id) ||
                !Number.isFinite(bidAmount) || bidAmount <= 0) {
                socket.emit('error', { message: 'Invalid bid data' });
                return;
            }

            session = await mongoose.startSession();
            let result = null;

            await session.withTransaction(async () => {
                result = null; // the transaction may be retried

                const user = await Users.findById(user_id).select('name').session(session);
                if (!user) return;

                // update only if this bid is high enough
                const item = await Items.findOneAndUpdate(
                    {
                        _id: item_id,
                        starting_price: { $lte: bidAmount },
                        $or: [
                            { current_price: null },
                            { current_price: { $lt: bidAmount } }
                        ]
                    },
                    { current_price: bidAmount },
                    { session, new: true }
                );
                if (!item) return;

                const bid = await new Bids({
                    amount: bidAmount, user_id, item_id, name: user.name
                }).save({ session });

                result = { bid, currentPrice: item.current_price, bidInterval: item.bid_interval };
            });

            // emit only after the transaction has committed
            if (result) {
                io.to(item_id).emit('getbid', result);
            } else {
                socket.emit('error', { message: 'Bid rejected: too low, or user/item not found' });
            }
        } catch (err) {
            console.error('Error processing bid:', err);
            socket.emit('error', { message: 'Internal server error' });
        } finally {
            if (session) await session.endSession();
        }
    });

    socket.on('Message', async (data) => {
        try {
            const { user_id, item_id } = data || {};

            if (!isValidId(user_id) || !isValidId(item_id)) {
                socket.emit('error', { message: 'Invalid input: user_id and item_id are required' });
                return;
            }

            const [user, bids] = await Promise.all([
                Users.findById(user_id),
                Bids.find({ item_id }).sort({ timestamp: -1 }).limit(5)
            ]);

            if (!user) {
                socket.emit('user_not_found', { message: 'User not found', user_id });
                return;
            }

            if (bids.length > 0) {
                socket.emit('bids_retrieved', { bids });
            } else {
                socket.emit('no_bids_found', { message: 'No bids found for this item', item_id });
            }
        } catch (err) {
            console.error('Internal error:', err);
            socket.emit('error', { message: 'Internal server error' });
        }
    });
});
