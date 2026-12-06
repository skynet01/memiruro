// Episode 2 shape: both providers attach Japanese-script files to Dub too.
module.exports = function texhnolyze({ unique = true } = {}) {
  return { tracks: ['ssub', 'sub', 'dub'].map(track => ({ track,
    providers: ['icarus', 'anikoto'].map(provider => {
      const file = provider === 'icarus' ? 'https://subs.example/icarus/english.jpeg' : 'https://subs.example/anikoto/subtitles/eng-2.vtt';
      return { provider,
        subtitles: [{ language: 'en', label: 'Full subtitles', file: `${file}?token=${track}` },
          ...(track === 'dub' && unique ? [{ language: 'en', label: 'Signs', file: `https://subs.example/${provider}/dub-signs.vtt` }] : [])],
        servers: [{ server: 'primary', headers: { Referer: `https://${provider}.example/` },
          streams: [{ url: `https://${provider}.example/${track}/master.m3u8` }] }]
      };
    })
  })) };
};
