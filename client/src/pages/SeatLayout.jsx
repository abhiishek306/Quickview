import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import Loading from '../components/Loading';
import { assets } from '../assets/assets';
import { ArrowRightIcon, ClockIcon } from 'lucide-react';
import isoTimeFormat from '../lib/isoTimeFormat';
import BlurCircle from '../components/BlurCircle';
import { toast } from 'react-hot-toast';
import { useAppContext } from '../context/AppContext';
import { io } from 'socket.io-client';

const SeatLayout = () => {
  const groupRows=[['A','B'],['C','D'],['E','F'],['G','H'],['I','J']];
  const{id,date}=useParams();
  const[selectedSeats,setSelectedSeats]=useState([]);
  const[selectedTime,setSelectedTime]=useState(null);
  const[show,setShow]=useState(null);
  const[occupiedSeats,setOccupiedSeats]=useState([]);
  const[seatLocks,setSeatLocks]=useState({});
  const[clockNow,setClockNow]=useState(Date.now());
  const socketRef = useRef(null);
  const navigate=useNavigate();
  const timings=show?.dateTime?.[date] || [];
  const socketBaseUrl = (import.meta.env.VITE_SOCKET_URL || import.meta.env.VITE_BASE_URL || window.location.origin).replace(/\/api\/?$/, '');

  const{axios,getToken,user}=useAppContext();
  const getshow=async()=>{
    try{
      const {data}=await axios.get(`/api/show/${id}`);
      if(data.success){
        setShow(data);
      }

    }
    catch(error){
      console.log(error);
    }
  }
  const handleSeatClick=(seatId)=>{
    if(!selectedTime){
      return toast('Please select a time slot first');
    }
    if(!selectedSeats.includes(seatId) && selectedSeats.length>4){
      return toast('You can select maximum 5 seats');
    }
    if(occupiedSeats.includes(seatId)){
      return toast('Seat already occupied. Please select another seat');
    }
    if(seatLocks[seatId]?.expiresAt > clockNow){
      return toast('Seat is currently held. Please select another seat');
    }
    setSelectedSeats(prev=>prev.includes(seatId) ? prev.filter(seat=>seat!==seatId) : [...prev,seatId]);
  }
 const renderSeats=(row,count=9)=>(
  <div key={row} className='flex gap-2 mt-2'>
    <div className='flex flex-wrap items-center justify-center gap-2'>
      {
        Array.from({length:count},(_,i)=>{
          const seatId=`${row}${i+1}`;
          const isOccupied=occupiedSeats.includes(seatId);
          const isHeld=seatLocks[seatId]?.expiresAt > clockNow;
          return(
            <button
              key={seatId}
              onClick={()=>handleSeatClick(seatId)}
              disabled={isOccupied || isHeld}
              aria-label={`${seatId}${isOccupied ? ', booked' : isHeld ? ', held' : ', available'}`}
              className={`h-8 w-8 rounded border border-primary/60 cursor-pointer${selectedSeats.includes(seatId) ? " bg-primary text-white" : ""}${isOccupied ? " bg-primary text-white opacity-50" : ""}${isHeld ? " bg-amber-500/30 text-amber-100 opacity-80 cursor-not-allowed" : ""}`}
            >
              {seatId}
            </button>
          )
        }
      )
      }
    </div>
  </div>
 )
 const getOccupiedSeats=useCallback(async()=>{
  try{
    const {data}=await axios.get(`/api/booking/seats/${selectedTime.showId}`)
    if(data.success){
      setOccupiedSeats(data.occupiedSeats);
      setSeatLocks(Object.fromEntries((data.seatLocks || []).map((lock)=>[lock.seatId,lock])));
  }
  else{
    toast.error(data.message)
  }
  }
  catch(error){
    console.log(error);
  }
},[axios,selectedTime?.showId])
   const bookTickets=async()=>{
    try{
      if(!user)return toast.error("Please sign in to book tickets");
      if(!selectedTime || !selectedSeats.length){
        return toast.error("Please select time and seats to proceed");
      }
      const {data}=await axios.post('/api/booking/create',{
        showId:selectedTime.showId,
        selectedSeats
      },{
        headers:{Authorization:`Bearer ${await getToken()}`}
      })
      if(data.success){
        window.location.href=data.url;
      }
      else{
        toast.error(data.message);
      }

    }
    catch(error){
      toast.error(error.message);
    }
   }

  useEffect(()=>{
    getshow();
  },[])
  useEffect(()=>{
    const timer=setInterval(()=>setClockNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[])
  useEffect(()=>{
    if(selectedTime && selectedTime.showId){
      getOccupiedSeats()
      setSelectedSeats([])
    }
  },[selectedTime,getOccupiedSeats])

  useEffect(() => {
    const socket = io(socketBaseUrl, {
      transports: ['websocket', 'polling'],
    });

    socketRef.current = socket;

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [socketBaseUrl]);

  useEffect(() => {
    if (!socketRef.current || !selectedTime?.showId) {
      return;
    }

    const socket = socketRef.current;
    const roomId = selectedTime.showId;

    const onSeatsUpdated = (payload) => {
      if (!payload || payload.showId !== roomId) {
        return;
      }

      const nextOccupiedSeats = payload.occupiedSeats || [];
      setOccupiedSeats(nextOccupiedSeats);
      setSelectedSeats((currentSeats) =>
        currentSeats.filter((seat) => !nextOccupiedSeats.includes(seat))
      );
    };

    const onSeatsLocked = (payload) => {
      if (!payload || payload.showId !== roomId) return;
      const locks=Object.fromEntries((payload.seatIds || []).map((seatId)=>[seatId,{
        seatId,
        userId:payload.userId,
        expiresAt:payload.expiresAt,
      }]));
      setSeatLocks((currentLocks)=>({...currentLocks,...locks}));
      if (payload.userId !== user?.id) {
        setSelectedSeats((currentSeats)=>currentSeats.filter((seat)=>!payload.seatIds?.includes(seat)));
      }
    };

    const onSeatsReleased = (payload) => {
      if (!payload || payload.showId !== roomId) return;
      setSeatLocks((currentLocks)=>{
        const nextLocks={...currentLocks};
        (payload.seatIds || []).forEach((seatId)=>delete nextLocks[seatId]);
        return nextLocks;
      });
    };

    const onSeatsBooked = (payload) => {
      if (!payload || payload.showId !== roomId) return;
      const bookedSeats=payload.occupiedSeats || payload.seatIds || [];
      setOccupiedSeats((currentSeats)=>[...new Set([...currentSeats,...bookedSeats])]);
      setSelectedSeats((currentSeats)=>currentSeats.filter((seat)=>!bookedSeats.includes(seat)));
      setSeatLocks((currentLocks)=>{
        const nextLocks={...currentLocks};
        bookedSeats.forEach((seatId)=>delete nextLocks[seatId]);
        return nextLocks;
      });
    };

    const onConnect = () => {
      socket.emit('join:show', roomId);
      getOccupiedSeats();
    };

    socket.on('seats:updated', onSeatsUpdated);
    socket.on('seats:locked', onSeatsLocked);
    socket.on('seats:released', onSeatsReleased);
    socket.on('seats:booked', onSeatsBooked);
    socket.on('connect', onConnect);
    if (socket.connected) {
      socket.emit('join:show', roomId);
    }

    return () => {
      socket.emit('leave:show', roomId);
      socket.off('seats:updated', onSeatsUpdated);
      socket.off('seats:locked', onSeatsLocked);
      socket.off('seats:released', onSeatsReleased);
      socket.off('seats:booked', onSeatsBooked);
      socket.off('connect', onConnect);
    };
  }, [selectedTime?.showId,user?.id,getOccupiedSeats]);

  const mySeatLocks=Object.values(seatLocks).filter((lock)=>lock.userId===user?.id && lock.expiresAt>clockNow);
  const holdSeconds=Math.max(0,Math.ceil((Math.min(...mySeatLocks.map((lock)=>lock.expiresAt))-clockNow)/1000));
    
  return show ?  (
    <div className='flex flex-col md:flex-row px-6 md:px-16 lg:px-40 py-30 md:pt-50'>
      {/* Available Timings */}
      <div className='w-60 bg-primary/10 border border-primary/20 rounded-lg py-10 h-max md:sticky md:top-30'>
      <p className='text-lg font-semibold px-6'>Available Timings</p>
      {/* Seat Layout */}
      <div className='mt-5 space-y-1'>
        {timings.length === 0 ? (
          <p className='px-6 text-sm text-gray-400'>No showtimes available.</p>
        ) : timings.map((item)=> ( <div key={item.time} onClick={()=>setSelectedTime(item)} className={`flex items-center gap-2 px-6 py-2 w-max rounded-r-md cursor-pointer transition ${selectedTime?.time===item.time ? " bg-primary text-white" : "hover:bg-primary/20"} `}>
          <ClockIcon className='w-4 h-4' />
          <p className='text-sm'>{ isoTimeFormat(item.time)}</p>
        </div>))}
      </div>
      </div>
<div className='relative flex-1 flex flex-col items-center max-md:mt-16'>
  <BlurCircle top="-100px" left="-100px" />
  <BlurCircle bottom="0" right="0" />
  <h1 className='text-2xl font-semibold mb-4'>Select Your Seat</h1>
  <img src={assets.screenImage} alt="" />
  <p className='text-gray-400 text-sm mb-6'>SCREEN SIDE</p>
  {mySeatLocks.length>0 && <p className='text-amber-300 text-sm mb-2'>Your hold: {String(Math.floor(holdSeconds/60)).padStart(2,'0')}:{String(holdSeconds%60).padStart(2,'0')}</p>}
  <div className='flex flex-col items-center mt-10 text-xs text-gray-300'>
    <div className='grid grid-cols-2 md:grid-cols-1 gap-8 md:gap-2 mb-6'>
      {groupRows[0].map(row=>renderSeats(row))}
    </div>
     <div className='grid grid-cols-2 gap-11'>
    {
      groupRows.slice(1).map((group,idx)=>(
        <div key={idx}>
          {group.map(row=>renderSeats(row))}
        </div>
      ))
    }

  </div>
  </div>
  <button onClick={bookTickets} className='flex items-center gap-1 mt-20 px-10 py-3 text-sm bg-primary hover:bg-primary-dull transition rounded-full font-medium cursor-pointer active:scale-95'>Proceed to Checkout 
    <ArrowRightIcon strokeWidth={3} className='w-4 h-4'/>
     </button>

</div>
    </div>
  ) : (
    <Loading/>
  )
}

export default SeatLayout