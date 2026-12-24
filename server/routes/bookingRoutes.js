import express from "express";
import { createBooking, confirmLoadTestBooking, getOccupiedSeats, simulateLoadTestWebhook } from "../controllers/bookingController.js";

const bookingRouter=express.Router();


bookingRouter.post('/create',createBooking)
bookingRouter.post('/load-test/confirm', confirmLoadTestBooking)
bookingRouter.post('/load-test/webhook', simulateLoadTestWebhook)
bookingRouter.get('/seats/:showId', getOccupiedSeats);

export default bookingRouter;
