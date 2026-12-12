# Builds the sample images for the proxy's image test page (src/test-images).
# Run with: python3 tools/make-test-images.py  (needs Pillow)
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), '..', 'src', 'test-images')
os.makedirs(OUT, exist_ok=True)

def picture(w=160, h=100, label='', alpha=False):
    im = Image.new('RGBA' if alpha else 'RGB', (w, h), (0, 0, 0, 0) if alpha else (255, 255, 255))
    d = ImageDraw.Draw(im)
    for x in range(w):
        c = (int(255 * x / w), 120, int(255 * (1 - x / w)))
        d.line([(x, 0), (x, h * 2 // 3)], fill=c + ((255,) if alpha else ()))
    d.ellipse([w // 3, h // 4, w // 3 + h // 2, h // 4 + h // 2], fill=(255, 220, 0) + ((160,) if alpha else ()))
    d.text((6, h - 26), label, fill=(0, 0, 0) + ((255,) if alpha else ()))
    return im

p = lambda n: os.path.join(OUT, n)
picture(label='baseline JPEG').save(p('baseline.jpg'), quality=80)
picture(label='progressive JPEG').save(p('progressive.jpg'), quality=80, progressive=True)
picture(label='CMYK JPEG').convert('CMYK').save(p('cmyk.jpg'), quality=80)
picture(label='PNG 24-bit').save(p('rgb.png'))
picture(label='PNG alpha', alpha=True).save(p('alpha.png'))
picture(label='PNG 256 colours').convert('P', palette=Image.ADAPTIVE).save(p('palette.png'))
picture(label='GIF').convert('P', palette=Image.ADAPTIVE).save(p('plain.gif'))
picture(label='WebP').save(p('photo.webp'), quality=80)
picture(label='WebP with alpha', alpha=True).save(p('alpha.webp'))
# A big photo-sized JPEG, to see whether a large picture runs the browser
# out of memory. Mostly flat, so the file stays small.
big = Image.new('RGB', (3000, 2000), (200, 220, 240))
ImageDraw.Draw(big).ellipse([600, 300, 2400, 1700], fill=(240, 160, 60))
big.save(p('large.jpg'), quality=60)
# 16-bit PNG
import struct, zlib
w, h = 160, 100
rows = b''.join(b'\x00' + b''.join(struct.pack('>HHH', int(65535 * x / w), 30000, int(65535 * y / h)) for x in range(w)) for y in range(h))
def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
with open(p('deep.png'), 'wb') as f:
    f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 16, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows, 9)) + chunk(b'IEND', b''))
