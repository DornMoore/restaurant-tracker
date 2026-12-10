// Uploads a restaurant photo directly to Supabase Storage (the sync outbox
// only carries structured rows, never blobs), then writes the resulting
// public URL back through updateRestaurant(), same as any other field. Fires
// immediately on file selection as its own independent write, not bundled
// into the edit form's Save/Cancel — mirrors how addTag() already works as
// an independent action, and avoids "uploaded a photo, then hit Cancel and
// lost it."
import { supabase } from './auth/authService'
import { updateRestaurant } from './data/repo'
import { compressImage } from './imageCompress'

const BUCKET = 'restaurant-photos'

export async function uploadRestaurantPhoto(restaurantId: string, file: File): Promise<string> {
  const blob = await compressImage(file)
  const path = `${restaurantId}/${crypto.randomUUID()}.jpg`

  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, blob, {
    contentType: 'image/jpeg',
    upsert: false,
  })
  if (uploadError) throw new Error(`Could not upload photo: ${uploadError.message}`)

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(path)
  await updateRestaurant(restaurantId, { photo_url: data.publicUrl })
  return data.publicUrl
}
