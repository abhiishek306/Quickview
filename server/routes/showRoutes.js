import express from 'express';
import { clerkMiddleware } from '@clerk/express';
import { protectAdmin } from '../middleware/auth.js';
import { addShow, getNowPlayingMovies, getShow, getShows } from '../controllers/showController.js';
import { cacheMiddleware } from '../middleware/cache.js';

const showRouter=express.Router();

showRouter.get('/now-playing', cacheMiddleware({ prefix: 'show:now-playing', ttlSeconds: 300 }), getNowPlayingMovies)
showRouter.post('/add', clerkMiddleware(), protectAdmin, addShow);
showRouter.get("/all", cacheMiddleware({ prefix: 'show:all', ttlSeconds: 60 }), getShows);
showRouter.get("/:movieId", cacheMiddleware({ prefix: 'show:movie', ttlSeconds: 60 }), getShow);

export default showRouter;