export async function fetchWithRetry(url, options = {}, retries = 3) { // fetch
  for (let i = 0; i < retries; i++) { // loop
    try { // try
      const response = await fetch(url, options); // await
      if (!response.ok) { // check
        // 4xx
        if (response.status >= 400 && response.status < 500) { // client
          throw new Error(`Client Error: ${response.status} на ${url}`); // throw
        }
        throw new Error(`Server Error: ${response.status}`); // throw
      }
      return response; // return
    } catch (error) { // catch
      if (error.name === 'AbortError') throw error; // abort
      if (i === retries - 1) throw error; // last
      
      // backoff
      const delay = Math.pow(2, i) * 200 + Math.random() * 100; // jitter
      console.warn(`Помилка ${url}. Спроба ${i+2} через ${delay.toFixed(0)}мс...`); // log
      await new Promise(res => setTimeout(res, delay)); // wait
    }
  }
}

export async function loadAll(manifestUrl, signal, onProgress) { // load
  const res = await fetchWithRetry(manifestUrl, { signal }); // fetch
  const manifest = await res.json(); // parse
  
  const tasks = []; // tasks
  const assets = { images: {}, audio: {} }; // assets
  let loadedCount = 0; // count
  const total = Object.keys(manifest.images).length + Object.keys(manifest.audio).length; // total

  const updateProgress = () => { // progress
    loadedCount++; // inc
    if (onProgress) onProgress(loadedCount, total); // callback
  };

  // images
  for (const [key, url] of Object.entries(manifest.images)) { // iter
    tasks.push( // push
      fetchWithRetry(url, { signal }) // fetch
        .then(r => r.blob()) // blob
        .then(blob => { // chain
          return new Promise((resolve, reject) => { // promise
            const img = new Image(); // img
            img.onload = () => { assets.images[key] = img; updateProgress(); resolve(); }; // load
            img.onerror = () => reject(new Error(`Failed to decode image: ${url}`)); // err
            img.src = URL.createObjectURL(blob); // src
          });
        })
        .catch(e => { console.error(e); updateProgress(); }) // fallback
    );
  }

  // audio
  for (const [key, url] of Object.entries(manifest.audio)) { // iter
    tasks.push( // push
      fetchWithRetry(url, { signal }) // fetch
        .then(r => r.arrayBuffer()) // buffer
        .then(buffer => { assets.audio[key] = buffer; updateProgress(); }) // store
        .catch(e => { console.error(e); updateProgress(); }) // fallback
    );
  }

  // allSettled
  await Promise.allSettled(tasks); // wait
  return assets; // return
}