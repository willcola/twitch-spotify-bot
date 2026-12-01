const config = require('./config.json')

const DEBUG = false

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

	if(DEBUG) console.log('REFRESH TOKEN...', {url,options})

	const res = await fetch(url, { signal: AbortSignal.timeout(15000), ...options })
	const data = await res.json()
	if(!res.ok || !data?.access_token) {
		throw new Error(data?.error_description || data?.error?.message || `Spotify token refresh failed (${res.status})`)
	}

	if(DEBUG) console.log('TOKEN REFRESHED', {
		token_type: data.token_type,
		expires_in: data.expires_in,
		scope: data.scope,
	})

	return data
}
const getTrackFromPlayer = async (token) => {
	const url = `https://api.spotify.com/v1/me/player/currently-playing`

	const options = {
		method: 'GET',
		headers: { 'Authorization': `Bearer ${token}` },
	}

	const res = await fetch(url, { signal: AbortSignal.timeout(15000), ...options })
	const data = await res.json()
	if(!res.ok || !data?.item) {
		throw new Error(data?.error?.message || `Could not read the currently playing track (${res.status})`)
	}

	console.log('Song Got')
	console.log(data.item.name) // %output1%

	const names = []
	for(const artist of data.item.artists) names.push(artist.name)
	console.log(names.join(', ')) // %output2%
}

//run
const run = async () => {
	const auth = await refreshToken()
	const token = auth?.access_token
	if(!token) return

	await getTrackFromPlayer(token)
}

run().catch(err => {
	console.error(err.message || err)
	process.exitCode = 1
})
