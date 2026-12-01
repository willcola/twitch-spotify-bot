const config = require('./config.json')

// cli
const parseCliArgs = () => {
	const args = process.argv.slice(2)
	let debug = false
	const inputParts = []

	for(let i = 0; i < args.length; i++) {
		const arg = args[i]
		if (arg === '--debug' || arg === '-d') debug = true
		else if((arg === '--input' || arg === '-i') && args[i + 1]) inputParts.push(args[++i])
		else if(arg === '--help' || arg === '-h') return { help: true }
		else if(!arg.startsWith('-')) inputParts.push(arg)
	}

	return {
		debug,
		input: inputParts.join(' ') || process.env.URL,
	}
}
const cli = parseCliArgs()
if (cli.help) {
	console.log(`Usage: node send_to_queue.js [options] [song input]

Options:
  -d, --debug          Enable debug logging
  -i, --input <value>  Song name, Spotify URL, or YouTube URL to queue
  -h, --help           Show this help message

Examples:
  node send_to_queue.js --debug "Lullaby by Bennett"
  node send_to_queue.js -d "Lullaby - Bennett"
  node send_to_queue.js "https://open.spotify.com/track/67aNGns9ZH1jm6nruyzBGU"
  node send_to_queue.js -d "https://www.youtube.com/watch?v=PD12zGuqSRY"

If no input is passed, the URL environment variable is used (Streamer.bot).`)
	process.exit(0)
}
const URL = cli.input
const DEBUG = cli.debug

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const spotifyFetch = async (url, options = {}) => {
	const headers = {
		Accept: 'application/json',
		'User-Agent': 'twitch-spotify-bot',
		...options.headers,
	}
	const retries = options.method === 'GET' ? 3 : 1

	let lastMessage = 'Spotify request failed'
	for(let attempt = 1; attempt <= retries; attempt++) {
		let res
		let text = ''
		try {
			res = await fetch(url, { signal: AbortSignal.timeout(15000), ...options, headers })
			text = await res.text()
		} catch(err) {
			lastMessage = err.message
			if(attempt < retries) {
				await sleep(400 * attempt)
				continue
			}
			throw new Error(lastMessage)
		}

		const trimmed = text.trim()
		let data = null
		if(trimmed) {
			try {
				data = JSON.parse(trimmed)
			} catch {
				lastMessage = `Spotify returned a non-JSON response (${res.status}): ${trimmed.slice(0, 160)}`
				if(attempt < retries) {
					if(DEBUG) console.log(`RETRYING SPOTIFY REQUEST (${attempt}/${retries})...`, lastMessage)
					await sleep(400 * attempt)
					continue
				}
				return { res, data: null, text: trimmed }
			}
		}

		if((res.status === 429 || res.status >= 500) && attempt < retries) {
			lastMessage = data?.error?.message || `Spotify returned ${res.status}`
			if(DEBUG) console.log(`RETRYING SPOTIFY REQUEST (${attempt}/${retries})...`, lastMessage)
			await sleep(400 * attempt)
			continue
		}

		return { res, data, text: trimmed }
	}

	throw new Error(lastMessage)
}

// all of the things
const normalizeInput = (input) => {
	let normalized = input.trim()
	try { normalized = decodeURIComponent(normalized) }
	catch(e) {}
	return normalized.trim()
}
const parseSongQuery = (input) => {
	const trimmed = normalizeInput(input)
	
	const byMatch = trimmed.match(/^(.+?)\s+by\s+(.+)$/i)
	if(byMatch) return { track: byMatch[1].trim(), artist: byMatch[2].trim() }
	
	const dashMatch = trimmed.match(/^(.+?)\s+-\s+(.+)$/)
	if(dashMatch) return { track: dashMatch[1].trim(), artist: dashMatch[2].trim() }

	return { track: trimmed, artist: null }
}
const stripFeaturedArtist = (track) => {
	return track
		.replace(/\s*\((?:ft\.?|feat\.?|featuring)\s+[^)]+\)/gi, '')
		.replace(/\s+(?:ft\.?|feat\.?|featuring)\s+.+$/i, '')
		.trim()
}
const normalizeTrackParts = (parts) => ({
	track: stripFeaturedArtist(parts.track),
	artist: parts.artist,
})
const buildSearchQuery = ({ track, artist }) => {
	if(artist) return `track:${track} artist:${artist}`
	return track
}
const logSpotifyMatch = (track) => {
	if(!DEBUG || !track) return
	console.log('SPOTIFY MATCH:', {
		name: track.name,
		artists: track.artists.map(a => a.name).join(', '),
		url: track.external_urls?.spotify,
	})
}
const searchTrackByParts = async (token, parts) => {
	const query = buildSearchQuery(parts)
	const url = `https://api.spotify.com/v1/search?${new URLSearchParams({
		q: query,
		type: 'track',
		limit: '1',
	})}`

	const options = {
		method: 'GET',
		headers: { 'Authorization': `Bearer ${token}` },
	}

	if(DEBUG) console.log('SEARCHING TRACK...', { url, query })

	const { res, data, text } = await spotifyFetch(url, options)

	if(!data || data.error) {
		throw new Error(data?.error?.message || (text
			? `Spotify search failed (${res.status}): ${text.slice(0, 160)}`
			: `Spotify search failed (${res.status})`))
	}

	if(DEBUG) console.log('SEARCH RESULT', { data })

	return data?.tracks?.items?.[0] ?? null
}
const searchTrack = async (token, input) => {
	return searchTrackByParts(token, normalizeTrackParts(parseSongQuery(input)))
}
const searchTrackWithArtistFallback = async (token, parts) => {
	const normalized = normalizeTrackParts(parts)

	let track = await searchTrackByParts(token, normalized)
	if(track) return track

	if(!parts.artist) return null

	if(DEBUG) console.log('RETRYING WITH SWAPPED ARTIST/TRACK...', {
		track: normalized.artist,
		artist: normalized.track,
	})

	track = await searchTrackByParts(token, { track: normalized.artist, artist: normalized.track })
	if(track) return track

	if(DEBUG) console.log('RETRYING TRACK-ONLY...', { track: normalized.track })

	track = await searchTrackByParts(token, { track: normalized.track, artist: null })
	if(track) return track

	const freeText = [normalized.track, normalized.artist].filter(Boolean).join(' ')
	if(DEBUG) console.log('RETRYING FREE-TEXT SEARCH...', { query: freeText })

	return searchTrackByParts(token, { track: freeText, artist: null })
}
const isYouTubeUrl = (input) => {
	try {
		const url = new URL(normalizeInput(input))
		if(url.protocol !== 'https:') return false
		const host = url.hostname.toLowerCase().replace(/^www\./, '')
		if(host === 'youtu.be') return Boolean(url.pathname.slice(1))
		if(host !== 'youtube.com' && host !== 'm.youtube.com') return false
		return (url.pathname === '/watch' && Boolean(url.searchParams.get('v'))) ||
			(url.pathname.startsWith('/shorts/') && Boolean(url.pathname.split('/')[2]))
	} catch {
		return false
	}
}
const getYouTubeTitle = async (url) => {
	const oembedUrl = `https://www.youtube.com/oembed?${new URLSearchParams({
		url: normalizeInput(url),
		format: 'json',
	})}`

	if(DEBUG) console.log('FETCHING YOUTUBE OEMBED...', { url: oembedUrl })

	const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(10000) })
	if(!res.ok) {
		if(DEBUG) console.log('YOUTUBE OEMBED FAILED:', res.status)
		return null
	}

	const data = await res.json()
	return data?.title ?? null
}
const cleanYouTubeTitle = (title) => {
	let cleaned = title.trim()
	cleaned = cleaned.replace(/\s+-\s+Topic$/i, '')
	cleaned = cleaned.replace(/\s*\|[^|]*$/g, '')
	cleaned = cleaned.replace(/\s*\([^)]*\)/g, (match) => {
		if(/official|lyric|audio|video|visualizer|hd|4k|live|remix|extended|prod\.?/i.test(match)) return ''
		return match
	})
	cleaned = cleaned.replace(/\s*\[[^\]]*\]/g, (match) => {
		if(/official|lyric|audio|video|visualizer|hd|4k|live|remix|extended/i.test(match)) return ''
		return match
	})
	return cleaned.trim()
}
const parseYouTubeTitle = (title) => {
	const trimmed = cleanYouTubeTitle(title)
	
	const dashMatch = trimmed.match(/^(.+?)\s+-\s+(.+)$/)
	if(dashMatch) return { track: dashMatch[2].trim(), artist: dashMatch[1].trim() }
	
	const byMatch = trimmed.match(/^(.+?)\s+by\s+(.+)$/i)
	if(byMatch) return { track: byMatch[1].trim(), artist: byMatch[2].trim() }
	
	return { track: trimmed, artist: null }
}
const getTrackIdFromUrl = (url) => {
	const normalized = normalizeInput(url)
	const uriMatch = normalized.match(/^spotify:track:([a-zA-Z0-9]{22})$/)
	if(uriMatch) return uriMatch[1]

	try {
		const parsed = new URL(normalized)
		if(parsed.protocol !== 'https:') return
		const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
		if(host !== 'open.spotify.com') return
		const match = parsed.pathname.match(/^\/track\/([a-zA-Z0-9]{22})\/?$/)
		return match?.[1]
	} catch {
		return
	}
}
const resolveTrackId = async (token, input) => {
	const trackId = getTrackIdFromUrl(input)
	if(trackId) return trackId

	if(isYouTubeUrl(input)) {
		const title = await getYouTubeTitle(input)
		if(!title) return null

		const parts = parseYouTubeTitle(title)
		if(DEBUG) {
			console.log('YOUTUBE URL:', input)
			console.log('YOUTUBE TITLE:', title)
			console.log('CLEANED TITLE:', cleanYouTubeTitle(title))
			console.log('SEARCH PARTS:', parts)
			console.log('NORMALIZED PARTS:', normalizeTrackParts(parts))
		}

		const track = await searchTrackWithArtistFallback(token, parts)
		logSpotifyMatch(track)
		return track?.id ?? null
	}

	const track = await searchTrack(token, input)
	logSpotifyMatch(track)
	return track?.id ?? null
}
const refreshToken = async () => {
	const url = 'https://accounts.spotify.com/api/token'
	const body = new URLSearchParams({
		grant_type: 'refresh_token',
		refresh_token: config.refresh_token,
		client_id: config.id,
	})

	const options = {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded',
			'Authorization': `Basic ${Buffer.from(`${config.id}:${config.secret}`).toString('base64')}`
		},
		body,
	}

	if(DEBUG) console.log('REFRESH TOKEN...', { url })

	const { res, data, text } = await spotifyFetch(url, options)

	if(DEBUG) console.log('TOKEN REFRESHED', {
		token_type: data?.token_type,
		expires_in: data?.expires_in,
		scope: data?.scope,
		error: data?.error,
	})

	if(!data?.access_token) {
		throw new Error(data?.error_description || data?.error?.message || text || `Spotify token refresh failed (${res.status})`)
	}

	return data
}
const getDeviceId = async (token) => {
	const url = `https://api.spotify.com/v1/me/player/devices`

	const options = {
		method: 'GET',
		headers: { 'Authorization': `Bearer ${token}` },
	}

	if(DEBUG) console.log('GETTING DEVICE...', { url })

	const { res, data, text } = await spotifyFetch(url, options)

	if(DEBUG) console.log('GOT DEVICE', { data })

	if(!data || data.error) {
		throw new Error(data?.error?.message || (text
			? `Could not read Spotify devices (${res.status}): ${text.slice(0, 160)}`
			: `Could not read Spotify devices (${res.status})`))
	}

	const activeDevice = data?.devices?.find(e => e.is_active)
	const deviceId = activeDevice?.id

	return deviceId
}
const addSongToQueue = async (token, deviceId, trackId='6oRVdEIoIzZCbay6vDDSwf') => {
	const url = `https://api.spotify.com/v1/me/player/queue?${new URLSearchParams({
		uri: `spotify:track:${trackId}`,
		device_id: deviceId,
	})}`

	const options = {
		method: 'POST',
		headers: { 'Authorization': `Bearer ${token}` },
	}

	if(DEBUG) console.log('ADDING TO QUEUE...', { url })

	const { res, data, text } = await spotifyFetch(url, options)

	if(DEBUG) console.log('ADDING SONG', { status: res.status, error: data?.error })
	if(!res.ok) {
		console.log(data?.error?.message || text || `failed to add song (${res.status})`)
		return
	}

	const { data: data2 } = await spotifyFetch(`https://api.spotify.com/v1/tracks/${trackId}`, {
		method: 'GET',
		headers: { Authorization: `Bearer ${token}` },
	})

	console.log('Song Added')
	console.log(data2.name) // %output1%

	const names = []
	for(const artist of data2.artists) names.push(artist.name)
	console.log(names.join(', ')) // %output2%
}

//run
const run = async () => {
	//might wana add some error notifications if shit fails :)

	if (!URL) {
		console.log('No input provided. Pass a song name/URL or set the URL env var.')
		console.log('Example: node send_to_queue.js --debug "Lullaby by Bennett"')
		return
	}

	if (DEBUG) console.log('INPUT:', URL)

	const auth = await refreshToken()
	const token = auth?.access_token
	if(!token) return

	const trackId = await resolveTrackId(token, URL)
	if(!trackId) return

	const deviceId = await getDeviceId(token)
	if(!deviceId) return

	await addSongToQueue(token, deviceId, trackId)
}

run().catch(err => {
	console.error(err.message || err)
	process.exitCode = 1
})
