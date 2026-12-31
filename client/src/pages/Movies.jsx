import React from 'react' 
import MovieCard from '../components/MovieCard'
import BlurCircle from '../components/BlurCircle'
import { useAppContext } from '../context/AppContext'

const Movies = () => {

  const {allMovies}=useAppContext();

  return allMovies.length>0 ? (
    <div className='relative my-40 mb-60 px-6 md:px-16 lg:px-40 xl:px-44 overflow-hidden min-h-[80vh]'>
      <BlurCircle top="150px" left="0px"  />
      <BlurCircle bottom="50px" right="50px"  />
    <h1 className='text-lg font-medium my-4'>Now Showing</h1>
    <div className='flex flex-wrap max-sm:justify-center gap-8'>
      {allMovies.map((movie)=>(
        <MovieCard movie={movie} key={movie._id}/>
      ))} 
    </div>
    </div>
  ) : (
    <div className='flex flex-col items-center justify-center h-screen px-6 text-center'>
      <h1 className='text-3xl font-bold'>No Scheduled Movies Available</h1>
      <p className='mt-3 max-w-md text-sm text-gray-400'>Add showtimes from the Admin panel to make movies available for booking.</p>
    </div>
  )
}

export default Movies