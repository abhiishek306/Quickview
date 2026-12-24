import mongoose from 'mongoose';


const bookingSchema = new mongoose.Schema({
    user:{type:String, required:true,ref:'User'},
    show:{type:String,required:true,ref:'Show'},
    amount:{type:Number,required:true},
    bookedSeats:{type:Array,required:true},
    isPaid:{type:Boolean,default:false},
    status:{type:String,enum:['PENDING','CONFIRMED','EXPIRED','EXPIRED_CONFLICT'],default:'PENDING'},
    fencingToken:{type:String},
    holdExpiresAt:{type:Date},
    paymentLink:{type:String},
    paymentIntentId:{type:String},
    ledgerRevision:{type:Number,default:0,select:false},
},{timestamps:true});

bookingSchema.index({ show: 1, status: 1, isPaid: 1 });
bookingSchema.index({ status: 1, holdExpiresAt: 1 });
bookingSchema.index({ user: 1, show: 1, status: 1 });

const Booking=mongoose.model("Booking",bookingSchema);

export default Booking;
