import React from 'react'
import BlurCircle from './BlurCircle'
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import { useState } from 'react';

const DateSelect = ({dateTime,id}) => {
    const navigate=useNavigate();
    const[selected,setSelected]=useState(null);
    const dates = Object.keys(dateTime || {});
    const onBookHandler=()=>{
        if(!selected){
            return toast('Please select a date');
        }
        navigate(`/movies/${id}/${selected}`);
        scrollTo(0,0);

    }

  return (
    <div id='dateSelect' className='pt-30'>
        <div className='flex flex-col md:flex-row items-center justify-between gap-10 relative p-8 bg-primary/10 border border-primary/20 rounded-lg'>
        <BlurCircle top='-100px' left='-100px'/>
        <BlurCircle bottom='100px' right=' 0px'/>
        <div>
            <p className='text-lg font-semibold '>Choose Date</p>
            {dates.length === 0 ? (
                <p className='mt-5 text-sm text-gray-400'>No showtimes are available for this movie yet.</p>
            ) : (
            <div className='flex items-center gap-6 text-sm mt-5'>
                <ChevronLeftIcon width={28}/>
                <span className='grid grid-cols-3 md:flex flex-wrap md:max-w-lg gap-4'>
                    {
                        dates.map((date)=>(
                            <button onClick={()=>setSelected(date)} key={date} className={`flex flex-col items-center justify-center h-14 w-14 aspect-square rounded cursor-pointer ${selected ===date ? 'bg-primary text-white' : 'border border-primary/70'}`}>
                            <span>{new Date(`${date}T00:00:00Z`).getUTCDate()}</span>
                            <span > {new Date(`${date}T00:00:00Z`).toLocaleString("en-US",{month:'short',timeZone:'UTC'})}</span>
                            </button>
                   )) }
                </span>
                <ChevronRightIcon width={28}/>
            </div>
            )}

        </div>
        {dates.length > 0 && <button onClick={onBookHandler} className='bg-primary text-white px-8 py-2 mt-6 rounded hover:bg-primary/90 transition-all cursor-pointer'>Book Now</button>}
        </div>
    </div>
  )
}

export default DateSelect