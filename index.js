require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const { Groq } = require('groq-sdk');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());

// Setup Multer untuk menyimpan file di memori (RAM) sementara
const upload = multer({ storage: multer.memoryStorage() });

// Inisialisasi Supabase & Groq
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

app.post('/api/ingest-kurikulum', upload.single('file'), async (req, res) => {
  try {
    const { kurikulum_id } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: 'File PDF tidak ditemukan dalam request.' });
    }
    if (!kurikulum_id) {
      return res.status(400).json({ error: 'kurikulum_id wajib disertakan.' });
    }

    console.log(`Menerima file PDF: ${file.originalname} (${file.size} bytes)`);

    // 1. Ekstrak teks dari PDF
    const pdfData = await pdfParse(file.buffer);
    let rawText = pdfData.text;

    // 2. Pemotongan Teks (Chunking) untuk menghindari 413 Content Too Large
    // Batasi teks hingga maksimal ~15.000 karakter (sekitar 3000-4000 token)
    const MAX_CHARS = 15000;
    if (rawText.length > MAX_CHARS) {
      console.log(`Teks terlalu panjang (${rawText.length} char). Memotong ke ${MAX_CHARS} karakter pertama...`);
      rawText = rawText.substring(0, MAX_CHARS);
    }

    // 3. Proses dengan AI (Groq)
    console.log('Mengirim teks ke Groq AI...');
    const systemPrompt = `Anda adalah asisten teolog penyusun kurikulum gereja. Ekstrak informasi dari teks PDF berikut. TUGAS UTAMA: Buatkan materi pengajaran komprehensif. ATURAN MUTLAK: Jawab murni HANYA dengan JSON yang valid menggunakan skema berikut: { "judul_materi": "string", "deskripsi_singkat": "string", "isi_materi_lengkap": "string", "pertanyaan_diskusi": "string" }. DILARANG memberikan markdown seperti \`\`\`json atau teks pengantar apapun. Jika ada data yang tidak ditemukan, buatlah ringkasan logis berdasarkan konteks yang ada.`;

    const chatCompletion = await groq.chat.completions.create({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Berikut adalah isi dokumennya:\n\n${rawText}` }
      ],
      model: 'gemma2-9b-it', // Bisa diganti 'llama3-8b-8192' jika gemma penuh
      temperature: 0.2,
    });

    const aiResponse = chatCompletion.choices[0]?.message?.content || '';
    
    // 4. Parsing JSON secara aman
    let parsedData;
    try {
      // Cari posisi awal dan akhir kurung kurawal untuk membuang teks sisa
      const startIdx = aiResponse.indexOf('{');
      const endIdx = aiResponse.lastIndexOf('}');
      if (startIdx === -1 || endIdx === -1) throw new Error("Format JSON tidak ditemukan.");
      
      const cleanJsonStr = aiResponse.substring(startIdx, endIdx + 1);
      parsedData = JSON.parse(cleanJsonStr);
    } catch (parseError) {
      console.error("Gagal parsing JSON dari Groq:", aiResponse);
      return res.status(500).json({ error: 'AI mengembalikan format data yang tidak valid.', raw: aiResponse });
    }

    // 5. Simpan ke Supabase
    console.log('Menyimpan hasil ke Supabase...');
    const { data: insertedData, error: dbError } = await supabase
      .from('materi_kurikulum')
      .insert([{
        kurikulum_id: kurikulum_id,
        judul_materi: parsedData.judul_materi || 'Materi Tanpa Judul',
        deskripsi_singkat: parsedData.deskripsi_singkat || '',
        isi_materi_lengkap: parsedData.isi_materi_lengkap || '',
        pertanyaan_diskusi: parsedData.pertanyaan_diskusi || '',
        tipe_materi: 'AI Generated',
        url_materi: '#'
      }])
      .select()
      .single();

    if (dbError) throw dbError;

    console.log('Proses Ingest Berhasil!');
    res.status(200).json({
      success: true,
      message: 'Materi berhasil di-ingest dan disimpan.',
      data: insertedData
    });

  } catch (error) {
    console.error('Terjadi kesalahan sistem:', error);
    res.status(500).json({ error: error.message || 'Terjadi kesalahan internal server.' });
  }
});

// Jalankan Server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Micro-backend berjalan di port ${PORT}`);
});
