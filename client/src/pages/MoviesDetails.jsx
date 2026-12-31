import React, { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Heart, PlayCircleIcon, StarIcon } from 'lucide-react'
import { toast } from 'react-hot-toast'
import timeFormat from '../lib/timeFormat'
import BlurCircle from '../components/BlurCircle'
import DateSelect from '../components/DateSelect'
import MovieCard from '../components/MovieCard'
import Loading from '../components/Loading'
import { useAppContext } from '../context/AppContext'

const getEmbedUrl = (url) => {
  try {
    const parsedUrl = new URL(url)
    const videoId = parsedUrl.searchParams.get('v')
    return videoId ? `https://www.youtube.com/embed/${videoId}` : url
  } catch {
    return url
  }
}

const MoviesDetails = () => {
  const navigate = useNavigate()
  const { id } = useParams()
  const [show, setShow] = useState(null)
  const [isTrailerOpen, setIsTrailerOpen] = useState(false)

  const { shows, axios, getToken, user, fetchFavoriteMovies, favoriteMovies, image_base_url } = useAppContext()
  const trailerUrl = show?.movie?.trailerUrl || ''
  const trailerEmbedUrl = trailerUrl
    ? `${getEmbedUrl(trailerUrl)}${getEmbedUrl(trailerUrl).includes('?') ? '&' : '?'}autoplay=1&rel=0&modestbranding=1&playsinline=1`
    : ''

  const getShow = async () => {
    try {
      const { data } = await axios.get(`/api/show/${id}`)
      if (data.success) {
        setShow(data)
      }
    } catch (error) {
      console.log(error)
    }
  }

  const handleFavorite = async () => {
    try {
      if (!user) {
        return toast.error('Please sign in to add to favorites')
      }

      const { data } = await axios.post('/api/user/update-favorite', { movieId: id }, {
        headers: { Authorization: `Bearer ${await getToken()}` },
      })

      if (data.success) {
        await fetchFavoriteMovies()
        toast.success(data.message)
      }
    } catch (error) {
      console.log(error)
    }
  }

  useEffect(() => {
    getShow()
  }, [id])

  return show?.movie ? (
    <>
      <div className='px-6 md:px-16 lg:px-40 pt-30 md:pt-50'>
        <div className='flex flex-col md:flex-row gap-8 max-w-6xl mx-auto'>
          <img
            src={image_base_url + show.movie.poster_path}
            alt={show.movie.title}
            className='max-md:mx-auto rounded-xl h-104 max-w-70 object-cover'
          />
          <div className='relative flex flex-col gap-3'>
            <BlurCircle top='-100px' left='-100px' />
            <p className='text-primary'>ENGLISH</p>
            <h1 className='text-4xl font-semibold max-w-96 text-balance'>{show.movie.title}</h1>
            <div className='flex items-center gap-2 text-gray-300'>
              <StarIcon className='w-5 h-5 text-primary fill-primary' />
              {show.movie.vote_average.toFixed(1)} User Rating
            </div>
            <p className='text-gray-400 mt-2 text-sm leading-tight max-w-xl'>{show.movie.overview}</p>
            <p>
              {timeFormat(show.movie.runtime)}.{show.movie.genres.map((genre) => genre.name).join(',')}.{show.movie.release_date.split('-')[0]}
            </p>
            <div className='flex items-center flex-wrap gap-4 mt-4'>
              <button
                type='button'
                onClick={() => {
                  if (!trailerUrl) {
                    toast.error('Trailer is not available for this movie yet')
                    return
                  }

                  setIsTrailerOpen(true)
                }}
                disabled={!trailerUrl}
                className='flex items-center gap-2 px-7 py-3 text-sm bg-gray-800 hover:bg-gray-900 transition rounded-md font-medium cursor-pointer active:scale-95 disabled:cursor-not-allowed disabled:opacity-60'
              >
                <PlayCircleIcon className='w-5 h-5' />
                {trailerUrl ? 'Watch Trailer' : 'Trailer Unavailable'}
              </button>
              <a
                href='#dateSelect'
                className='px-10 py-3 text-sm bg-primary hover:bg-primary-dull transition rounded-md font-medium cursor-pointer active:scale-95'
              >
                Buy Tickets
              </a>
              <button
                onClick={handleFavorite}
                className='bg-gray-700 p-2.5 rounded-full transition cursor-pointer active:scale-95'
              >
                <Heart className={`w-5 h-5 ${favoriteMovies.find((movie) => movie._id === id) ? 'fill-primary text-primary' : ''}`} />
              </button>
            </div>
          </div>
        </div>

        <p className='text-lg font-medium mt-20'>Your Favorite Cast</p>
        <div className='overflow-x-auto no-scrollbar mt-8 pb-4'>
          <div className='flex items-center gap-4 w-max px-4'>
            {show.movie.casts.slice(0, 12).map((cast, index) => (
              <div key={index} className='flex flex-col items-center text-center'>
                <img
                  src={image_base_url + cast.profile_path}
                  alt={cast.name}
                  className='rounded-full h-20 md:h-20 aspect-square object-cover'
                />
                <p className='font-medium text-xs mt-3'>{cast.name}</p>
              </div>
            ))}
          </div>
        </div>

        <DateSelect dateTime={show.dateTime} id={id} />

        <p className='text-lg font-medium mt-20 mb-8'>You May Also Like</p>
        <div className='flex flex-wrap max-sm:justify-center gap-8'>
          {shows.slice(0, 4).map((movie, index) => (
            <MovieCard key={index} movie={movie} />
          ))}
        </div>

        <div className='flex justify-center mt-20'>
          <button
            onClick={() => {
              navigate('/movies')
              scrollTo(0, 0)
            }}
            className='px-10 py-3 text-sm bg-primary hover:bg-primary-dull transition rounded-md font-medium cursor-pointer'
          >
            Show More
          </button>
        </div>
      </div>

      {isTrailerOpen && (
        <div className='fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4 py-6 backdrop-blur-sm'>
          <div className='relative w-full max-w-5xl overflow-hidden rounded-2xl border border-white/10 bg-black shadow-2xl shadow-black/60'>
            <button
              type='button'
              onClick={() => setIsTrailerOpen(false)}
              className='absolute right-3 top-3 z-10 rounded-full bg-black/70 px-3 py-1 text-sm text-white hover:bg-black'
            >
              Close
            </button>
            <div className='aspect-video w-full bg-black'>
              {trailerEmbedUrl ? (
                <iframe
                  src={trailerEmbedUrl}
                  title={`${show.movie.title} trailer`}
                  className='h-full w-full'
                  allow='autoplay; encrypted-media; picture-in-picture'
                  allowFullScreen
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </>
  ) : show ? (
    <div className='flex min-h-[70vh] flex-col items-center justify-center px-6 text-center'>
      <h1 className='text-2xl font-semibold'>Movie details unavailable</h1>
      <button
        type='button'
        onClick={() => navigate('/movies')}
        className='mt-6 rounded-md bg-primary px-8 py-3 text-sm font-medium text-white'
      >
        Back to Movies
      </button>
    </div>
  ) : (
    <div><Loading /></div>
  )
}

export default MoviesDetails
