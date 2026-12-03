
import { uploadToSupabase } from "../configs/supabaseStorage.js";

export async function uploadImage(req, res) {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const publicUrl = await uploadToSupabase(req.file.path, 'uploads');

        res.json({ success: true, url: publicUrl, message: "Image uploaded successfully" });

    } catch (error) {
        console.error("Upload Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
}
