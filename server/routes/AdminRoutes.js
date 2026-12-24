import express from "express";
import { protectAdmin } from "../middleware/auth.js";
import { isAdmin } from "../controllers/adminController.js";
import { getDashboardData, getAllShows, getAllBookings } from "../controllers/adminController.js";
import { getLedgerAccountBalances } from "../controllers/ledgerController.js";

const adminRouter=express.Router();

adminRouter.get('/is-admin',protectAdmin,isAdmin)
adminRouter.get('/dashboard',protectAdmin,getDashboardData);
adminRouter.get('/all-shows',protectAdmin,getAllShows);
adminRouter.get('/all-bookings',protectAdmin,getAllBookings);
adminRouter.get('/ledger/balances',protectAdmin,getLedgerAccountBalances);
export default adminRouter;

